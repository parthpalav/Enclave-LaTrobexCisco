const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { checkDeployment } = require('../lib/deployment');
const { venue } = require('./helpers');

const ready = {
  LIVE_ALERTS: 'enabled',
  OPERATOR_ACCOUNTS: 'alice:correct-horse-battery,bob:another-long-pass',
  CROWDSHIELD_SECRET: 'a'.repeat(64),
  POSTGRES_PASSWORD: 'p'.repeat(20),
  MANAGED_DISPLAYS: 'lobby-1,gate-2:drill',
  ...(({ publicKey, privateKey }) => ({ VAPID_PUBLIC_KEY: publicKey, VAPID_PRIVATE_KEY: privateKey, VAPID_SUBJECT: 'mailto:ops@example.test' }))(require('web-push').generateVAPIDKeys()),
};
const bound = { ...venue, telemetry: { ...venue.telemetry, sourceFingerprint: '0123456789abcdef' } };

test('a complete live deployment passes and lists what the safety owner signs', () => {
  const report = checkDeployment(bound, ready, { cameras: [{ camera_id: 'cam-1', source_fingerprint: '0123456789abcdef', state: 'streaming' }] });
  assert.deepEqual(report.errors, []);
  assert.deepEqual(report.warnings, []);
  assert.deepEqual(report.operators, ['alice', 'bob']);
  assert.equal(report.routes.length, 4);
  assert.ok(report.routes.every((r) => r.destination && r.stepFree !== undefined));
});

test('example configs and incomplete live deployments fail with reasons', () => {
  const example = { ...bound, isExample: true };
  const errors = (v, env, opts) => checkDeployment(v, env, opts).errors.join(' | ');
  assert.match(errors(example, ready), /isExample/);
  assert.match(errors(bound, { ...ready, OPERATOR_ACCOUNTS: '' }), /OPERATOR_ACCOUNTS must name each operator/);
  assert.match(errors(bound, { ...ready, CROWDSHIELD_SECRET: 'generate-with-openssl-rand-hex-32' }), /example value/);
  assert.match(errors(bound, { ...ready, CROWDSHIELD_SECRET: 'short' }), /shorter than 32/);
  assert.match(errors(bound, { ...ready, OPERATOR_ACCOUNTS: 'alice:correct-horse-battery,Alice:other-long-pass' }), /twice/);
  assert.match(errors(bound, { ...ready, OPERATOR_ACCOUNTS: 'alice:short' }), /shorter than 12/);
  assert.match(errors(bound, { ...ready, MANAGED_DISPLAYS: 'lobby-1:oldkey' }), /MANAGED_DISPLAYS/);
  assert.match(errors(bound, { ...ready, CROWD_CAMERA_ID: 'cam-9' }), /not the camera the venue approved/);
  assert.match(errors(bound, { ...ready, CAMERA_ADMIN_HASH: 'paste output of: docker run' }), /CAMERA_ADMIN_HASH/);
  assert.match(errors(bound, { ...ready, VAPID_PRIVATE_KEY: '' }), /both VAPID_PUBLIC_KEY and VAPID_PRIVATE_KEY/);
  assert.match(errors(bound, { ...ready, VAPID_SUBJECT: 'ops@example.test' }), /VAPID_SUBJECT/);
  assert.match(checkDeployment(bound, { ...ready, VAPID_PUBLIC_KEY: '', VAPID_PRIVATE_KEY: '' }).warnings.join(), /web push is off/);
  assert.match(errors(bound, ready, { cameras: [{ camera_id: 'cam-1', source_fingerprint: 'ffffffffffffffff', state: 'streaming' }] }), /not the approved/);
  assert.match(errors(bound, ready, { cameras: [] }), /no camera cam-1/);
  // A drill deployment on the example venue is allowed, but says plainly what is not approved.
  const drill = checkDeployment(example, { ...ready, LIVE_ALERTS: 'disabled' });
  assert.deepEqual(drill.errors, []);
  assert.match(drill.warnings.join(' | '), /drills only.*packaged example/);
});

test('the script reads a Compose env file and exits 1 on blocking problems', async () => {
  const { main } = require('../scripts/validate-deployment');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'deploy-'));
  const venueFile = path.join(dir, 'venue.json');
  fs.writeFileSync(venueFile, JSON.stringify({ ...JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'config', 'venue.json'), 'utf8')), isExample: false }));
  const envFile = path.join(dir, '.env');
  const lines = Object.entries(ready).map(([k, v]) => `${k}=${v}`);
  fs.writeFileSync(envFile, [...lines, "CAMERA_ADMIN_HASH='$2a$14$abcdefghijklmnopqrstuv'"].join('\n'));
  const log = console.log;
  console.log = () => {};
  try {
    assert.equal(await main(['--env', envFile, '--venue', venueFile]), 0);
    fs.appendFileSync(envFile, '\nOPERATOR_PASSWORD=change-me\n');
    assert.equal(await main(['--env', envFile, '--venue', venueFile, '--json']), 1);
  } finally {
    console.log = log;
  }
});
