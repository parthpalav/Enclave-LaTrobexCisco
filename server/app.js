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
function createRelay({ venue, auth, store, crowd = null, logger = defaultLogger, staticDir = null, corsOrigins = null }) {
  const app = express();
  app.disable('x-powered-by');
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

  const failures = new Map();
  const tooManyFailures = (ip) => {
    const recent = (failures.get(ip) || []).filter((t) => Date.now() - t < LOGIN_WINDOW_MS);
    failures.set(ip, recent);
    return recent.length >= LOGIN_MAX_FAILURES;
  };

  const requireOperator = (req, res, next) => {
    const token = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
    const claims = auth.verify(token);
    if (!claims || claims.role !== 'operator' || claims.venueId !== venue.id) {
      return res.status(401).json({ error: 'unauthorized' });
    }
    req.operator = claims;
    next();
  };

  const relay = express.Router();

  relay.post('/auth/login', (req, res) => {
    const ip = req.ip;
    if (tooManyFailures(ip)) return res.status(429).json({ error: 'too_many_attempts' });
    const { password, name } = req.body || {};
    const token = auth.login(password, name, venue.id);
    if (!token) {
      failures.get(ip).push(Date.now());
      logger.warn('Login failed', `from ${ip}`);
      return res.status(401).json({ error: 'invalid_credentials' });
    }
    const claims = auth.verify(token);
    logger.info('Operator signed in', claims.name);
    res.json({ token, name: claims.name, expiresAt: claims.exp });
  });

  relay.get('/auth/session', requireOperator, (req, res) => {
    res.json({ name: req.operator.name, expiresAt: req.operator.exp });
  });

  relay.get('/venue', (req, res) => res.json(publicVenue(venue)));

  relay.get('/incidents', requireOperator, (req, res) => {
    res.json({ current: store.snapshot(), audit: store.recentAudit(100) });
  });

  relay.get('/health', (req, res) => {
    const snap = store.snapshot();
    res.json({
      healthy: true,
      venueId: venue.id,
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
  const io = new Server(server, {
    cors: corsOrigins ? { origin: corsOrigins.includes('*') ? true : corsOrigins } : undefined,
    transports: ['websocket', 'polling'],
  });
  initSocketHandler(io, { auth, store, venue, logger, crowd });

  return { app, server, io, requireOperator };
}

module.exports = { createRelay };
