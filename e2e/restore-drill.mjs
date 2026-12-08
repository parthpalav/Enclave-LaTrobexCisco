// Restore drill on the disposable stack: real containers, killed from outside mid-restore.
// Needs STACK_COMPOSE, BASE_URL, OPERATOR_PASSWORD and NODE_EXTRA_CA_CERTS (Caddy's local root), set by scripts/release-check.sh.
import { execSync, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
import { io } from 'socket.io-client';

const { STACK_COMPOSE, BASE_URL = 'https://localhost:8443', OPERATOR_PASSWORD = 'scratch-drill-pw', LEGACY_VENUE } = process.env;
assert.ok(STACK_COMPOSE, 'STACK_COMPOSE is not set; run scripts/release-check.sh');
const dc = (args) => execSync(`${STACK_COMPOSE} ${args}`, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
const dcTry = (args) => spawnSync('sh', ['-c', `${STACK_COMPOSE} ${args}`], { encoding: 'utf8' });
const docker = (args) => execSync(`docker ${args}`, { encoding: 'utf8' });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const step = (msg) => console.log(`- ${msg}`);
const errorLine = (run) => (run.stdout + run.stderr).split('\n').find((l) => /Error:|refus|restore/i.test(l))?.trim();

async function healthy() {
  for (let i = 0; i < 120; i += 1) {
    try {
      if ((await fetch(`${BASE_URL}/relay/health`)).ok) return;
    } catch {}
    await sleep(500);
  }
  throw new Error('relay not healthy through HTTPS');
}
async function login() {
  const res = await fetch(`${BASE_URL}/relay/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'Restore drill', password: OPERATOR_PASSWORD }) });
  assert.equal(res.status, 200, 'operator login');
  return (await res.json()).token;
}
async function current() {
  const token = await login();
  const res = await fetch(`${BASE_URL}/relay/incidents`, { headers: { authorization: `Bearer ${token}` } });
  const body = await res.json();
  return { drill: body.current.drill, audit: body.audit };
}
async function operator() {
  const token = await login();
  const s = io(BASE_URL, { auth: { token }, transports: ['websocket'] });
  await new Promise((resolve, reject) => { s.on('session', resolve); s.on('connect_error', reject); });
  const send = (event, data) => new Promise((r) => s.emit(event, { v: 1, requestId: randomUUID(), issuedAt: Date.now(), ...data }, r));
  return { send, close: () => s.disconnect() };
}
async function startRelay() {
  dc('start relay');
  await healthy();
}
async function expectState(revision, phase) {
  await startRelay();
  const { drill, audit } = await current();
  assert.equal(drill?.revision, revision, 'restored revision');
  assert.equal(drill?.phase, phase, 'restored phase');
  assert.ok(audit.some((a) => a.revision === revision), 'audit has an entry for the restored revision');
  dc('stop relay');
  step(`relay serves revision ${revision} (${phase}) through HTTPS`);
}

/** Starts a restore in its own container, pauses it just before the state file is installed, and kills it from outside. */
async function killedRestore(backupDir, { damage }) {
  const name = `restore-drill-${process.pid}-${damage ? 'damaged' : 'intact'}`;
  const script = [
    "const { restore } = require('./scripts/restore');",
    "restore(process.argv[1], '/data', { allowOlder: true, hooks: { beforeInstall: (n) => {",
    "  if (!/^incidents-/.test(n)) return;",
    "  console.log('PAUSED-BEFORE-STATE');",
    '  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 300000);',
    '} } });',
  ].join(' ');
  dc(`run -d --no-deps --name ${name} relay node -e "${script}" ${backupDir}`);
  for (let i = 0; !docker(`logs ${name} 2>&1`).includes('PAUSED-BEFORE-STATE'); i += 1) {
    assert.ok(i < 120, `restore container never paused: ${docker(`logs ${name} 2>&1`)}`);
    await sleep(250);
  }
  if (damage) docker(`exec ${name} sh -c 'rm /data/.restore-*/incidents-*.json'`);
  docker(`kill ${name}`);
  docker(`rm ${name}`);
  step(`restore container killed before installing state (${damage ? 'staged copy damaged' : 'staged copy intact'})`);

  await sleep(16_000); // the killed restore's data lock goes stale
  const blocked = dcTry('run --rm --no-deps relay timeout 20 node server.js');
  assert.notEqual(blocked.status, 0, 'relay must not start on an interrupted restore');
  assert.match(blocked.stdout + blocked.stderr, /--recover/, 'the refusal names the fix');
  step(`relay refused to start: ${errorLine(blocked)}`);
  const out = dc('run --rm --no-deps relay node scripts/restore.js --recover /data').trim();
  step(`--recover: ${out}`);
  return out;
}

await healthy();
let op = await operator();
const raised = await op.send('incident:raise', { hazard: 'EARTHQUAKE', mode: 'drill' });
assert.ok(raised.ok, `raise: ${JSON.stringify(raised)}`);
const id = raised.incident.id;
const r0 = raised.incident.revision; // revisions count per relay, so a fresh stack or a reused one both work
const backupOut = dc('exec -T relay node scripts/backup.js /data /backups').trim();
const backupDir = backupOut.match(/ to (\S+)$/m)[1];
step(`backup at shelter: ${backupOut}`);
assert.ok((await op.send('incident:phase', { incidentId: id, phase: 'evacuate' })).ok);
op.close();
dc('stop relay');

// 1. Damaged staged copy: recovery reinstalls the complete previous checkpoint (evacuate).
assert.match(await killedRestore(backupDir, { damage: true }), /previous files are back/);
await expectState(r0 + 1, 'evacuate');

// 2. Clean rollback to the backup.
const clean = dc(`run --rm --no-deps relay node scripts/restore.js ${backupDir} /data --allow-older`).trim();
step(`clean rollback: ${clean.split('\n')[0]}`);
await expectState(r0, 'shelter');

// 3. Intact staged copy: recovery finishes the restore.
await startRelay();
op = await operator();
assert.ok((await op.send('incident:phase', { incidentId: id, phase: 'evacuate' })).ok);
op.close();
dc('stop relay');
assert.match(await killedRestore(backupDir, { damage: false }), /completed/);
await expectState(r0, 'shelter');

// 4. Old configuration is refused with a reason instead of starting.
const oldDisplays = dcTry('run --rm --no-deps -e MANAGED_DISPLAYS=lobby-1:oldkey relay timeout 20 node server.js');
assert.notEqual(oldDisplays.status, 0, 'id:key MANAGED_DISPLAYS must be refused');
step(`old MANAGED_DISPLAYS refused: ${errorLine(oldDisplays)}`);
if (LEGACY_VENUE) {
  const oldVenue = dcTry(`run --rm --no-deps -v ${LEGACY_VENUE}:/app/config/legacy.json:ro -e VENUE_CONFIG=/app/config/legacy.json relay timeout 20 node server.js`);
  assert.notEqual(oldVenue.status, 0, 'a pre-route venue file must be refused');
  step(`legacy venue file refused: ${errorLine(oldVenue)}`);
} else {
  step('legacy venue file: skipped (LEGACY_VENUE not set)');
}

await startRelay();
console.log('restore drill passed');
process.exit(0);
