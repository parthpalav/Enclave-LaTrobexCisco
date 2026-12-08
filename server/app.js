const express = require('express');
const http = require('http');
const path = require('path');
const fs = require('fs');
const { Server } = require('socket.io');

const defaultLogger = require('./utils/logger');
const { initSocketHandler } = require('./socket/socketHandler');
const { publicVenue } = require('./lib/venue');
const { CommandError, STAFF_ACTIONS } = require('./lib/incidentStore');
const { validSubscription } = require('./lib/push');

const LOGIN_WINDOW_MS = 60_000;
const LOGIN_MAX_FAILURES = 5;

/**
 * Builds the relay without listening, so tests can start it on a random port.
 */
function createRelay({ venue, auth, store, crowd = null, logger = defaultLogger, staticDir = null, corsOrigins = null, trustProxy = null, liveEnabled = false, registry, push = null }) {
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

  // Incident history for staff: same sign-in as the console. Nothing here holds credentials or personal data
  // beyond operator names, screen ids and times.
  relay.get('/incidents/history', requireOperator, (req, res) => {
    try {
      res.json({ incidents: store.history() });
    } catch (err) {
      logger.alert('Incident history unreadable', err.message);
      res.status(500).json({ error: 'history_unavailable' });
    }
  });

  const timeline = (id) => {
    const found = store.timeline(id);
    if (!found) return null;
    const incident = store.findAny(id);
    return {
      ...found,
      delivery: incident ? sockets.deliveryFor(incident) : null,
      // Per step: how fast enrolled screens, open browsers and push reached people. Null once only the audit log is left.
      results: incident ? sockets.resultsFor(incident, found.events) : null,
    };
  };

  relay.get('/incidents/:id/timeline', requireOperator, (req, res) => {
    try {
      const found = timeline(req.params.id);
      if (!found) return res.status(404).json({ error: 'not_found' });
      res.json(found);
    } catch (err) {
      logger.alert('Incident timeline unreadable', err.message);
      res.status(500).json({ error: 'history_unavailable' });
    }
  });

  relay.get('/incidents/:id/export', requireOperator, (req, res) => {
    try {
      const found = timeline(req.params.id);
      if (!found) return res.status(404).json({ error: 'not_found' });
      logger.info('Incident exported', `${req.params.id} by ${req.operator.name}`);
      audit({ action: 'incident_exported', incidentId: req.params.id, actor: req.operator.name });
      res.setHeader('Content-Disposition', `attachment; filename="incident-${req.params.id.replace(/[^A-Za-z0-9-]/g, '')}.json"`);
      res.setHeader('Cache-Control', 'no-store');
      res.json({ format: 'crowdshield-incident-export/1', venueId: venue.id, exportedAt: new Date().toISOString(), exportedBy: req.operator.name, ...found });
    } catch (err) {
      logger.alert('Incident export failed', err.message);
      res.status(500).json({ error: 'history_unavailable' });
    }
  });

  // A person's acknowledgement or manual escalation. It changes no screen. Live incidents need a named account,
  // like every other live action.
  relay.post('/incidents/:id/staff-actions', requireOperator, (req, res) => {
    const { action, revision, note = '', requestId, issuedAt } = req.body || {};
    if (!STAFF_ACTIONS.includes(action) || !Number.isInteger(revision) || typeof note !== 'string' || note.length > 500 ||
        typeof requestId !== 'string' || !/^[A-Za-z0-9_-]{1,80}$/.test(requestId)) {
      return res.status(400).json({ error: 'invalid_request' });
    }
    if (req.operator.shared && store.findAny(req.params.id)?.mode === 'live') return res.status(403).json({ error: 'named_account_required' });
    try {
      const result = store.recordStaffAction({ incidentId: req.params.id, revision, action, actor: req.operator.name, note: note.trim(), requestId, issuedAt });
      if (!result.replayed) logger.info(`Staff ${action}`, `${req.params.id} rev ${revision} by ${req.operator.name}`);
      res.status(result.replayed ? 200 : 201).json(result);
    } catch (err) {
      if (err instanceof CommandError) {
        const status = { not_found: 404, revision_changed: 409, request_id_reused: 409 }[err.code] || 400;
        return res.status(status).json({ error: err.code, ...(err.incident ? { incident: err.incident } : {}) });
      }
      logger.alert('Staff action not saved', err.message);
      res.status(500).json({ error: 'storage_failed' });
    }
  });

  // Web push: attendee phones opt in from /display and get alerts with the page closed. Anonymous, like the page.
  relay.get('/push/key', (req, res) => (push ? res.json({ publicKey: push.publicKey }) : res.status(404).json({ error: 'push_not_configured' })));

  relay.post('/push/subscriptions', (req, res) => {
    if (!push) return res.status(404).json({ error: 'push_not_configured' });
    const sub = validSubscription(req.body);
    if (!sub) return res.status(400).json({ error: 'invalid_subscription' });
    try {
      if (!push.subscribe(sub)) return res.status(503).json({ error: 'push_full' });
    } catch (err) {
      logger.alert('Push subscription not saved', err.message);
      return res.status(500).json({ error: 'storage_failed' });
    }
    res.status(201).json({ ok: true, audience: sub.audience });
  });

  // Same answer whether or not the endpoint was known; the endpoint itself is the phone's secret.
  // POST, not DELETE, so a cross-origin page needs no extra CORS method.
  relay.post('/push/unsubscribe', (req, res) => {
    if (!push) return res.status(404).json({ error: 'push_not_configured' });
    const endpoint = (req.body || {}).endpoint;
    if (typeof endpoint !== 'string') return res.status(400).json({ error: 'invalid_request' });
    try {
      push.unsubscribe(endpoint);
    } catch (err) {
      logger.alert('Push unsubscribe not saved', err.message);
      return res.status(500).json({ error: 'storage_failed' });
    }
    res.json({ ok: true });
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
      push: push ? { configured: true, subscribers: push.counts() } : { configured: false },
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
  sockets = initSocketHandler(io, { auth, store, venue, logger, crowd, liveEnabled, registry, push });

  // Re-send crowd state on a timer so screens notice when a feed goes stale.
  if (crowd) {
    const timer = setInterval(() => sockets.emitCrowd(), 2000);
    server.on('close', () => clearInterval(timer));
  }

  return { app, server, io, requireOperator };
}

module.exports = { createRelay };
