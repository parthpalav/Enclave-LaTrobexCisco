const path = require('path');
const crypto = require('crypto');

const logger = require('./utils/logger');
const { createRelay } = require('./app');
const { createAuth } = require('./lib/auth');
const { loadVenue } = require('./lib/venue');
const { IncidentStore } = require('./lib/incidentStore');
const { startCrowdSimulation } = require('./services/crowdSimulation');

const PORT = Number(process.env.PORT) || 5001;
const HOST = process.env.HOST || '0.0.0.0';

const venue = loadVenue(process.env.VENUE_CONFIG || path.join(__dirname, 'config', 'venue.json'));

let operatorPassword = process.env.OPERATOR_PASSWORD;
if (!operatorPassword) {
  operatorPassword = crypto.randomBytes(6).toString('base64url');
  logger.alert('No OPERATOR_PASSWORD set', `Generated one for this run: ${operatorPassword}`);
}
if (!process.env.CROWDSHIELD_SECRET) {
  logger.warn('No CROWDSHIELD_SECRET set', 'Operator sessions will end when the relay restarts.');
}

const auth = createAuth({
  secret: process.env.CROWDSHIELD_SECRET || crypto.randomBytes(32).toString('hex'),
  operatorPassword,
  telemetryKey: process.env.TELEMETRY_KEY,
});
const store = new IncidentStore({ dir: process.env.DATA_DIR || path.join(__dirname, 'data'), venueId: venue.id });
const corsOrigins = process.env.CORS_ORIGINS ? process.env.CORS_ORIGINS.split(',').map((s) => s.trim()) : null;

const { server, io } = createRelay({
  venue,
  auth,
  store,
  logger,
  corsOrigins,
  staticDir: process.env.STATIC_DIR || null,
});

server.listen(PORT, HOST, () => {
  logger.success('Relay started', `${venue.name} (${venue.id}) on http://${HOST}:${PORT}`);
  startCrowdSimulation(io);
});

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    logger.warn('Port Conflict', `Port ${PORT} is in use. Exiting...`);
    process.exit(1);
  }
  console.error('Server error:', err);
});

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    logger.warn('Relay shutdown', `Received ${signal}`);
    io.close();
    server.close(() => process.exit(0));
  });
}
