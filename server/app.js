const express = require('express');
const http = require('http');
const path = require('path');
const fs = require('fs');
const { Server } = require('socket.io');

const defaultLogger = require('./utils/logger');
const { initSocketHandler } = require('./socket/socketHandler');
const { publicVenue } = require('./lib/venue');

const LOGIN_WINDOW_MS = 60_000;
const LOGIN_MAX_FAILURES = 5;

/**
 * Builds the relay without listening, so tests can start it on a random port.
 */
function createRelay({ venue, auth, store, crowd = null, logger = defaultLogger, staticDir = null, corsOrigins = null, trustProxy = null, liveEnabled = false, registry }) {
  const app = express();
  app.disable('x-powered-by');
  // Behind a reverse proxy, use the client address it forwards so login limits apply per client.
  if (trustProxy) app.set('trust proxy', trustProxy);
  app.use(express.json({ limit: '32kb' }));

  if (corsOrigins) {
    app.use((req, res, next) => {
      const origin = req.headers.origin;
      if (origin && (corsOrigins.includes('*') || corsOrigins.includes(origin))) {
        res.setHeader('Access-Control-Allow-Origin', origin);
        res.setHeader('Vary', 'Origin');
        res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Telemetry-Key');
      }
      if (req.method === 'OPTIONS') return res.sendStatus(204);
      next();
    });
  }

  const failures = new Map(); // ip -> recent failure times; only addresses with recent failures are kept
  const recentFailures = (ip) => (failures.get(ip) || []).filter((t) => Date.now() - t < LOGIN_WINDOW_MS);
  const recordFailure = (ip) => {
    if (failures.size > 10_000) {
      for (const [key, times] of failures) if (!times.some((t) => Date.now() - t < LOGIN_WINDOW_MS)) failures.delete(key);
    }
    failures.set(ip, [...recentFailures(ip), Date.now()]);
  };

  const requireOperator = (req, res, next) => {
    const token = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
    const claims = auth.verify(token);
    if (!claims || claims.role !== 'operator' || claims.venueId !== venue.id) {
      return res.status(401).json({ error: 'unauthorized' });
    }
    req.operator = claims;
    req.token = token;
    next();
  };

  let io = null; // io and sockets are created below; routes run only after they exist
  let sockets = null;
  const relay = express.Router();

  relay.post('/auth/login', (req, res) => {
    const ip = req.ip;
    if (recentFailures(ip).length >= LOGIN_MAX_FAILURES) return res.status(429).json({ error: 'too_many_attempts' });
    const { password, name } = req.body || {};
    const token = auth.login(password, name, venue.id);
    if (!token) {
      recordFailure(ip);
      logger.warn('Login failed', `from ${ip}`);
      return res.status(401).json({ error: 'invalid_credentials' });
    }
    failures.delete(ip);
    const claims = auth.verify(token);
    logger.info('Operator signed in', `${claims.name}${claims.shared ? ' (shared password)' : ''}`);
    res.json({ token, name: claims.name, expiresAt: claims.exp });
  });

  // Signing out revokes the token on the relay and drops any socket still using it.
  relay.post('/auth/logout', requireOperator, (req, res) => {
    try {
      auth.revoke(req.token);
    } catch (err) {
      logger.alert('Sign-out not saved', err.message);
      return res.status(500).json({ error: 'logout_not_saved' });
    }
    for (const socket of io.sockets.sockets.values()) {
      if (socket.data.jti === req.operator.jti) socket.disconnect(true);
    }
    logger.info('Operator signed out', req.operator.name);
    res.json({ ok: true });
  });

  relay.get('/auth/session', requireOperator, (req, res) => {
    res.json({ name: req.operator.name, expiresAt: req.operator.exp });
  });

  relay.get('/venue', (req, res) => res.json(publicVenue(venue, { liveEnabled })));

  // Screen enroll and revoke go into the incident audit log. The action has already happened when this runs,
  // so a failed write is raised loudly (and /relay/health turns 503) rather than undoing it.
  const audit = (entry) => {
    try {
      store.appendAudit(entry);
    } catch (err) {
      logger.alert('Audit entry not saved', `${entry.action} ${entry.deviceId}: ${err.message}`);
    }
  };

  // Enrolling a screen: an operator makes a one-time code (10 minutes), the screen swaps it for its own session.
  relay.post('/displays/:id/enrollment', requireOperator, (req, res) => {
    const created = registry.createEnrollment(req.params.id, req.operator.name);
    if (!created) return res.status(404).json({ error: 'unknown_display' });
    logger.info('Display enrollment code created', `${req.params.id} by ${req.operator.name}`);
    audit({ action: 'display_enrollment_code', deviceId: req.params.id, actor: req.operator.name });
    res.json({ deviceId: req.params.id, ...created });
  });

  relay.post('/displays/enroll', (req, res) => {
    const ip = req.ip;
    if (recentFailures(ip).length >= LOGIN_MAX_FAILURES) return res.status(429).json({ error: 'too_many_attempts' });
    let enrolled;
    try {
      enrolled = registry.enroll((req.body || {}).code);
    } catch (err) {
      logger.alert('Display enrollment not saved', err.message);
      return res.status(500).json({ error: 'enrollment_not_saved' });
    }
    if (!enrolled) {
      recordFailure(ip);
      return res.status(401).json({ error: 'invalid_or_expired_code' });
    }
    sockets.disconnectDevice(enrolled.deviceId); // the screen it replaces, if any, loses its session now
    sockets.emitDisplays();
    logger.info('Display enrolled', `${enrolled.deviceId} (${enrolled.audience})`);
    audit({ action: 'display_enrolled', deviceId: enrolled.deviceId, audience: enrolled.audience, actor: registry.sessions[enrolled.deviceId]?.enrolledBy || null });
    res.json(enrolled);
  });

  relay.post('/displays/:id/revoke', requireOperator, (req, res) => {
    let revoked;
    try {
      revoked = registry.revoke(req.params.id);
    } catch (err) {
      logger.alert('Display revocation not saved', err.message);
      return res.status(500).json({ error: 'revocation_not_saved' });
    }
    if (!revoked) return res.status(404).json({ error: 'unknown_display' });
    sockets.disconnectDevice(req.params.id);
    sockets.emitDisplays();
    logger.warn('Display revoked', `${req.params.id} by ${req.operator.name}`);
    audit({ action: 'display_revoked', deviceId: req.params.id, actor: req.operator.name });
    res.json({ ok: true });
  });

  relay.get('/incidents', requireOperator, (req, res) => {
    res.json({ current: store.snapshot(), audit: store.recentAudit(100) });
  });

  // Camera bridges or edge nodes can push counts here instead of being polled.
  // Only one feed is authoritative; with CROWDVISION_URL set the relay polls and push is refused.
  relay.post('/telemetry', (req, res) => {
    if (!crowd) return res.status(404).json({ error: 'telemetry_not_enabled' });
    if (!auth.checkTelemetryKey(req.headers['x-telemetry-key'])) return res.status(401).json({ error: 'unauthorized' });
    if (crowd.authority !== 'push') return res.status(409).json({ error: `${crowd.authority}_is_authoritative` });
    const { count, capturedAt, processedAt, cameraId, sourceKind, sourceFingerprint, generation, observationKey } = req.body || {};
    const time = (v) => (typeof v === 'string' ? Date.parse(v) : v);
    // The bridge must say what produced the count; a missing kind is never assumed to be a live camera.
    if (!['camera', 'recording'].includes(sourceKind)) return res.status(400).json({ error: 'sourceKind must be camera or recording' });
    try {
      const accepted = crowd.update({
        count,
        capturedAt: time(capturedAt),
        processedAt: Number.isFinite(time(processedAt)) ? time(processedAt) : null,
        source: { kind: sourceKind, cameraId, fingerprint: sourceFingerprint, generation, observationKey },
      });
      if (accepted) sockets.emitCrowd();
      res.status(accepted ? 202 : 409).json({ accepted });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  // Readiness: 503 unless incident state can be saved and no audit entries are stuck.
  relay.get('/health', (req, res) => {
    const snap = store.snapshot();
    const storageError = store.probeWritable();
    const audit = store.auditBacklog();
    const ready = !storageError && audit.pending === 0;
    res.status(ready ? 200 : 503).json({
      healthy: ready,
      storage: storageError ? { ok: false, error: storageError } : { ok: true },
      audit,
      venueId: venue.id,
      liveAlerts: liveEnabled ? 'enabled' : 'disabled',
      liveIncident: snap.live ? snap.live.state : 'none',
      drillIncident: snap.drill ? snap.drill.state : 'none',
      crowd: crowd ? crowd.current().freshness : 'not_configured',
    });
  });

  app.use('/relay', relay);
  app.get('/health', (req, res) => res.json({ healthy: true }));

  if (staticDir && fs.existsSync(path.join(staticDir, 'index.html'))) {
    app.use(express.static(staticDir, { index: false }));
    app.get(/^\/(?!relay|socket\.io|api|control-room).*/, (req, res) => res.sendFile(path.join(staticDir, 'index.html')));
  } else {
    app.get('/', (req, res) => res.json({ status: 'CrowdShield relay running' }));
  }

  const server = http.createServer(app);
  io = new Server(server, {
    cors: corsOrigins ? { origin: corsOrigins.includes('*') ? true : corsOrigins } : undefined,
    transports: ['websocket', 'polling'],
  });
  sockets = initSocketHandler(io, { auth, store, venue, logger, crowd, liveEnabled, registry });

  // Re-send crowd state on a timer so screens notice when a feed goes stale.
  if (crowd) {
    const timer = setInterval(() => sockets.emitCrowd(), 2000);
    server.on('close', () => clearInterval(timer));
  }

  return { app, server, io, requireOperator };
}

module.exports = { createRelay };
