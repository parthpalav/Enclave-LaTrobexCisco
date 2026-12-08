// One-command demo: the relay serving the built dashboard, drills only, a scripted crowd, web push on.
// Run from the repo root with `npm run demo` (builds first). Open http://localhost:5001/demo.
// Its password, secret and push keys are made once and kept in .demo/ so phones stay opted in between runs.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const root = path.join(__dirname, '..', '..');
const dataDir = path.resolve(process.env.DEMO_DATA_DIR || path.join(root, '.demo'));
const staticDir = path.join(root, 'dist');
if (!fs.existsSync(path.join(staticDir, 'index.html'))) {
  console.error('No built dashboard in dist/. Run "npm run demo" from the repo root (it builds first).');
  process.exit(1);
}
try {
  require.resolve('web-push');
} catch {
  console.error('Relay dependencies are missing. Run "cd server && npm ci" once.');
  process.exit(1);
}

fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
const settingsFile = path.join(dataDir, 'demo-settings.json');
let settings;
try {
  settings = JSON.parse(fs.readFileSync(settingsFile, 'utf8'));
} catch {
  const { publicKey, privateKey } = require('web-push').generateVAPIDKeys();
  settings = { password: crypto.randomBytes(4).toString('hex'), secret: crypto.randomBytes(32).toString('hex'), publicKey, privateKey };
  fs.writeFileSync(settingsFile, JSON.stringify(settings, null, 2), { mode: 0o600 });
}

const port = process.env.PORT || '5001';
// Only this computer can reach it unless DEMO_HOST says otherwise; the password is short.
const host = process.env.DEMO_HOST || '127.0.0.1';
Object.assign(process.env, {
  PORT: port,
  HOST: host,
  DATA_DIR: dataDir,
  STATIC_DIR: staticDir,
  OPERATOR_PASSWORD: settings.password,
  CROWDSHIELD_SECRET: settings.secret,
  VAPID_PUBLIC_KEY: settings.publicKey,
  VAPID_PRIVATE_KEY: settings.privateKey,
  VAPID_SUBJECT: 'mailto:demo@crowdshield.invalid',
  SIMULATE_CROWD: '1',
  LIVE_ALERTS: 'disabled',
  OPERATOR_ACCOUNTS: '',
  MANAGED_DISPLAYS: 'stage-billboard:drill', // enrolled by the /demo page once an operator signs in
  CROWDVISION_URL: '',
});

console.log(`
  CrowdShield demo (drills only, simulated crowd)
  Open        http://localhost:${port}/demo
  Password    ${settings.password}   (any name)
  Phone page  http://localhost:${port}/display?audience=drill
  The crowd fills up over about 90 seconds and empties once a drill evacuates.
`);
require('../server.js');
