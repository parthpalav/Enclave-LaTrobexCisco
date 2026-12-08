const path = require('path');
const crypto = require('crypto');

const logger = require('./utils/logger');
const { createRelay } = require('./app');
const { parseManagedDisplays } = require('./socket/socketHandler');
const { createAuth, parseAccounts } = require('./lib/auth');
const { loadVenue } = require('./lib/venue');
const { liveProblems } = require('./lib/deployment');
const { IncidentStore } = require('./lib/incidentStore');
const { DisplayRegistry } = require('./lib/displayRegistry');
const { createCrowdState } = require('./lib/crowdState');
const { startCameraPoll, startSimulation } = require('./services/crowdFeeds');
const { createPush } = require('./lib/push');

const PORT = Number(process.env.PORT) || 5001;
const HOST = process.env.HOST || '0.0.0.0';

const venue = loadVenue(process.env.VENUE_CONFIG || path.join(__dirname, 'config', 'venue.json'));

// Live alerts are off unless asked for, and asking for them with an unready venue stops the relay.
const liveEnabled = process.env.LIVE_ALERTS === 'enabled';
if (liveEnabled) {
  // The same checks scripts/validate-deployment.js reports before a release.
  const problems = liveProblems(venue, process.env);
  if (problems.length) {
    console.error(`LIVE_ALERTS=enabled but the relay is not ready for live alerts:\n - ${problems.join('\n - ')}`);
    process.exit(1);
  }
} else {
  logger.warn('Live alerts disabled', 'Drills only. Set LIVE_ALERTS=enabled with an approved venue config to allow live alerts.');
}

const accounts = parseAccounts(process.env.OPERATOR_ACCOUNTS);
let operatorPassword = process.env.OPERATOR_PASSWORD;
if (!operatorPassword && !accounts.length) {
  operatorPassword = crypto.randomBytes(6).toString('base64url');
  logger.alert('No OPERATOR_PASSWORD set', `Generated one for this run: ${operatorPassword}`);
}
if (!process.env.CROWDSHIELD_SECRET) {
  logger.warn('No CROWDSHIELD_SECRET set', 'Operator sessions will end when the relay restarts.');
}

const dataDir = process.env.DATA_DIR || path.join(__dirname, 'data');
require('fs').mkdirSync(dataDir, { recursive: true });
// One relay per data folder: a second one (or a restore) would write over the first.
try {
  require('./lib/dataLock').holdDataLock(dataDir);
  // An interrupted restore leaves a marker; starting now could show an empty or mixed state.
  if (require('fs').existsSync(path.join(dataDir, 'restore-in-progress.json'))) {
    throw new Error(`A restore into ${dataDir} was interrupted. Run "node scripts/restore.js --recover ${dataDir}" before starting the relay.`);
  }
} catch (err) {
  console.error(err.message);
  process.exit(1);
}
const auth = createAuth({
  secret: process.env.CROWDSHIELD_SECRET || crypto.randomBytes(32).toString('hex'),
  revocationFile: path.join(dataDir, `revoked-sessions-${venue.id}.json`),
  operatorPassword,
  accounts,
  telemetryKey: process.env.TELEMETRY_KEY,
});
const store = new IncidentStore({ dir: dataDir, venueId: venue.id });
if (store.current('live')?.state === 'active' && !accounts.length) {
  logger.alert('A live incident is still active', 'No OPERATOR_ACCOUNTS are set, so nobody can move it on or end it. Set named accounts and restart.');
}
const cameraId = process.env.CROWD_CAMERA_ID || venue.telemetry.cameraId;
let authority = 'push';
if (process.env.CROWDVISION_URL) authority = 'poll';
else if (process.env.SIMULATE_CROWD === '1') authority = 'simulated';
const crowd = createCrowdState({ venue, cameraId, authority });
const push = createPush({
  file: path.join(dataDir, `push-subscriptions-${venue.id}.json`),
  publicKey: process.env.VAPID_PUBLIC_KEY,
  privateKey: process.env.VAPID_PRIVATE_KEY,
  subject: process.env.VAPID_SUBJECT,
  logger,
});
if (!push) logger.warn('Web push off', 'Set VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY and VAPID_SUBJECT to let phones get alerts with the page closed.');
const corsOrigins = process.env.CORS_ORIGINS ? process.env.CORS_ORIGINS.split(',').map((s) => s.trim()) : null;

const { server, io } = createRelay({
  venue,
  auth,
  store,
  crowd,
  logger,
  corsOrigins,
  staticDir: process.env.STATIC_DIR ? path.resolve(process.env.STATIC_DIR) : null,
  trustProxy: process.env.TRUST_PROXY || null,
  liveEnabled,
  push,
  registry: new DisplayRegistry({
    file: path.join(dataDir, `displays-${venue.id}.json`),
    displays: parseManagedDisplays(process.env.MANAGED_DISPLAYS),
  }),
});

server.listen(PORT, HOST, () => {
  logger.success('Relay started', `${venue.name} (${venue.id}) on http://${HOST}:${PORT}`);
  if (process.env.CROWDVISION_URL) {
    startCameraPoll({ baseUrl: process.env.CROWDVISION_URL, cameraId, crowd, logger });
    logger.info('Crowd feed', `Polling CrowdVision camera ${cameraId}`);
  } else if (process.env.SIMULATE_CROWD === '1') {
    startSimulation({ crowd, venue, store });
    logger.warn('Crowd feed', 'SIMULATE_CROWD=1: a scripted demo crowd that fills up and empties during a drill evacuation, for operators and drill screens only');
  } else {
    logger.warn('Crowd feed', 'No CROWDVISION_URL set. Crowd level shows as unavailable until a camera reports.');
  }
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
    // Idle keep-alive sockets (a reverse proxy keeps some open) would hold close() until Docker
    // SIGKILLs the relay, which leaves the data lock behind. Exiting runs the lock release.
    server.closeAllConnections();
    setTimeout(() => process.exit(0), 1000).unref();
  });
}
