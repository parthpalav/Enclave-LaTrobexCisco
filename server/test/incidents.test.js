const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');

const { startRelay, emitAck, emitRaw, waitFor, received, auth } = require('./helpers');
const { IncidentStore } = require('../lib/incidentStore');

test('displays cannot raise or clear incidents', async (t) => {
  const relay = await startRelay();
  t.after(relay.close);
  const display = await relay.client({ clientType: 'attendee' });
  assert.deepEqual(await emitAck(display, 'incident:raise', { hazard: 'FIRE', mode: 'live' }), { ok: false, error: 'forbidden' });
  assert.deepEqual(await emitAck(display, 'incident:clear', { incidentId: 'x' }), { ok: false, error: 'forbidden' });
  assert.equal(relay.store.current('live'), null);
});

test('a forged or foreign token is refused at connect', async (t) => {
  const relay = await startRelay();
  t.after(relay.close);
  await assert.rejects(relay.client({ token: 'abc.def' }), /unauthorized/);
  await assert.rejects(relay.client({ token: auth.login('pw', 'Tester', 'other-venue') }), /wrong_venue/);
});

test('operator raise is acknowledged, saved and reaches connected displays', async (t) => {
  const relay = await startRelay();
  t.after(relay.close);
  const display = await relay.client({ clientType: 'billboard' });
  const op = await relay.operator();

  const res = await emitAck(op, 'incident:raise', { hazard: 'EARTHQUAKE', mode: 'live', requestId: 'r1' });
  assert.equal(res.ok, true);
  assert.equal(res.incident.state, 'active');
  assert.equal(res.incident.raisedBy, 'Tester');
  assert.match(res.incident.message.headline, /Drop, cover/);

  const got = await waitFor(() => received(display, 'incident')[0]);
  assert.equal(got.id, res.incident.id);
  assert.ok(fs.existsSync(relay.store.stateFile), 'state written to disk');
});

test('duplicate raise and retried request ids do not create a second incident', async (t) => {
  const relay = await startRelay();
  t.after(relay.close);
  const op = await relay.operator();
  const a = await emitAck(op, 'incident:raise', { hazard: 'FIRE', mode: 'live', requestId: 'same' });
  const b = await emitAck(op, 'incident:raise', { hazard: 'FIRE', mode: 'live', requestId: 'same' });
  const c = await emitAck(op, 'incident:raise', { hazard: 'FIRE', mode: 'live', requestId: 'other' });
  // The retry replays the first attempt's answer (it did change things), and nothing new happens.
  assert.equal(b.changed, true);
  assert.equal(b.replayed, true);
  assert.equal(b.incident.revision, a.incident.revision);
  assert.equal(c.changed, false);
  assert.equal(c.replayed, undefined);
  assert.equal(a.incident.id, c.incident.id);
  const reused = await emitAck(op, 'incident:raise', { hazard: 'GENERAL', mode: 'live', requestId: 'same' });
  assert.deepEqual(reused, { ok: false, error: 'request_id_reused' });
});

test('a different hazard only replaces the active incident when asked to', async (t) => {
  const relay = await startRelay();
  t.after(relay.close);
  const op = await relay.operator();
  const a = (await emitAck(op, 'incident:raise', { hazard: 'FIRE', mode: 'live', requestId: 'a' })).incident;

  const refused = await emitAck(op, 'incident:raise', { hazard: 'EARTHQUAKE', mode: 'live', requestId: 'b' });
  assert.equal(refused.error, 'active_incident_exists');
  assert.equal(refused.incident.id, a.id);

  const b = await emitAck(op, 'incident:raise', { hazard: 'EARTHQUAKE', mode: 'live', requestId: 'b2', replaces: a.id });
  assert.equal(b.changed, true);
  assert.equal(b.incident.supersedes, a.id);

  // A delayed retry of A returns A's committed outcome and leaves B in place.
  const retry = await emitAck(op, 'incident:raise', { hazard: 'FIRE', mode: 'live', requestId: 'a' });
  assert.equal(retry.ok, true);
  assert.equal(retry.replayed, true);
  assert.equal(retry.superseded, true);
  assert.equal(retry.incident.id, a.id);
  assert.equal(relay.store.current('live').id, b.incident.id);
});

test('a failed save changes nothing, broadcasts nothing, and the retry works', async (t) => {
  const relay = await startRelay();
  t.after(relay.close);
  const display = await relay.client({ clientType: 'attendee' });
  const op = await relay.operator();

  for (const method of ['fsyncSync', 'renameSync']) {
    const mock = t.mock.method(fs, method, () => {
      throw new Error('disk full');
    });
    const failed = await emitAck(op, 'incident:raise', { hazard: 'FIRE', mode: 'live', requestId: 'r' });
    mock.mock.restore();
    assert.deepEqual(failed, { ok: false, error: 'storage_failed' });
    assert.equal(relay.store.current('live'), null);
    const late = await relay.client({ clientType: 'attendee' });
    assert.deepEqual(await waitFor(() => received(late, 'incident-snapshot')[0]), []);
  }
  assert.equal(received(display, 'incident').length, 0);

  const ok = await emitAck(op, 'incident:raise', { hazard: 'FIRE', mode: 'live', requestId: 'r' });
  assert.equal(ok.changed, true);
  await waitFor(() => received(display, 'incident')[0]);

  const mock = t.mock.method(fs, 'renameSync', () => {
    throw new Error('disk full');
  });
  const clearFailed = await emitAck(op, 'incident:clear', { incidentId: ok.incident.id, requestId: 'c' });
  mock.mock.restore();
  assert.equal(clearFailed.error, 'storage_failed');
  assert.equal(relay.store.current('live').state, 'active');
  const cleared = await emitAck(op, 'incident:clear', { incidentId: ok.incident.id, requestId: 'c' });
  assert.equal(cleared.changed, true);
});

test('a failed audit append still commits, and the entry is written later', async (t) => {
  const first = await startRelay();
  const op = await first.operator();
  const openSync = fs.openSync;
  const mock = t.mock.method(fs, 'openSync', (file, ...rest) => {
    if (String(file).endsWith('.jsonl')) throw new Error('audit disk full');
    return openSync(file, ...rest);
  });
  const res = await emitAck(op, 'incident:raise', { hazard: 'FIRE', mode: 'live', requestId: 'x' });
  mock.mock.restore();
  assert.equal(res.ok, true);
  assert.deepEqual(first.store.recentAudit(), []);
  await first.close();

  // After a restart the outbox is flushed, and the request id still maps to the same outcome.
  const second = await startRelay({ dir: first.dir });
  t.after(second.close);
  assert.equal(second.store.recentAudit().length, 1);
  const op2 = await second.operator();
  const retry = await emitAck(op2, 'incident:raise', { hazard: 'FIRE', mode: 'live', requestId: 'x', issuedAt: Date.now() });
  assert.equal(retry.replayed, true);
  assert.equal(retry.incident.id, res.incident.id);
});

test('late joiners get the active incident and then the clear', async (t) => {
  const relay = await startRelay();
  t.after(relay.close);
  const op = await relay.operator();
  const { incident } = await emitAck(op, 'incident:raise', { hazard: 'OVERCROWDING', mode: 'live' });

  const late = await relay.client({ clientType: 'attendee' });
  const snap = await waitFor(() => received(late, 'incident-snapshot')[0]);
  assert.equal(snap[0].id, incident.id);
  assert.equal(snap[0].state, 'active');

  const cleared = await emitAck(op, 'incident:clear', { incidentId: incident.id });
  assert.equal(cleared.incident.state, 'cleared');
  assert.ok(cleared.incident.revision > incident.revision);
  await waitFor(() => received(late, 'incident').find((i) => i.state === 'cleared'));

  // A screen that missed the clear message still sees cleared state on reconnect.
  const rejoined = await relay.client({ clientType: 'attendee' });
  const again = await waitFor(() => received(rejoined, 'incident-snapshot')[0]);
  assert.equal(again[0].state, 'cleared');
});

test('incident state survives a relay restart', async (t) => {
  const first = await startRelay();
  const op = await first.operator();
  const { incident } = await emitAck(op, 'incident:raise', { hazard: 'FIRE', mode: 'live' });
  await first.close();

  const second = await startRelay({ dir: first.dir });
  t.after(second.close);
  const display = await second.client();
  const snap = await waitFor(() => received(display, 'incident-snapshot')[0]);
  assert.equal(snap[0].id, incident.id);
  const audit = second.store.recentAudit();
  assert.equal(audit.at(-1).action, 'raise');
  assert.equal(audit.at(-1).actor, 'Tester');
});

test('drills only reach the drill audience and simulator events must be drills', async (t) => {
  const relay = await startRelay();
  t.after(relay.close);
  const live = await relay.client({ clientType: 'attendee' });
  const drill = await relay.client({ clientType: 'attendee', audience: 'drill' });
  const op = await relay.operator();

  const refused = await emitAck(op, 'incident:raise', { hazard: 'EARTHQUAKE', mode: 'live', source: 'seismos-drill' });
  assert.deepEqual(refused, { ok: false, error: 'simulator_must_be_drill' });

  const res = await emitAck(op, 'incident:raise', { hazard: 'EARTHQUAKE', mode: 'drill', source: 'seismos-drill' });
  assert.equal(res.incident.mode, 'drill');
  await waitFor(() => received(drill, 'incident')[0]);
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(received(live, 'incident').length, 0);
  assert.equal(relay.store.current('live'), null);
});

test('device roster goes to operators only and receipts are counted per device', async (t) => {
  const relay = await startRelay();
  t.after(relay.close);
  const op = await relay.operator();
  const phone = await relay.client({ clientType: 'attendee', deviceId: 'phone-1' });
  await waitFor(() => received(op, 'devices').some((list) => list.length === 1));
  assert.equal(received(phone, 'devices').length, 0);

  const { incident } = await emitAck(op, 'incident:raise', { hazard: 'GENERAL', mode: 'live' });
  const rev = incident.revision;
  phone.emit('incident:receipt', { incidentId: incident.id, revision: rev - 1, stage: 'received' }); // wrong revision: ignored
  phone.emit('incident:receipt', { incidentId: incident.id, revision: rev, stage: 'received' });
  phone.emit('incident:receipt', { incidentId: incident.id, revision: rev, stage: 'rendered' });
  phone.emit('incident:receipt', { incidentId: incident.id, revision: rev, stage: 'rendered' });
  const summary = await waitFor(() => received(op, 'incident-receipts').find((r) => r.rendered === 1));
  assert.equal(summary.received, 1);
  assert.equal(summary.revision, rev);
  assert.deepEqual(summary.byType.attendee, { received: 1, rendered: 1, visible: 0 });

  // The clear is a new revision with its own receipts.
  const cleared = (await emitAck(op, 'incident:clear', { incidentId: incident.id })).incident;
  phone.emit('incident:receipt', { incidentId: incident.id, revision: cleared.revision, stage: 'received' });
  const clearSummary = await waitFor(() =>
    received(op, 'incident-receipts').find((r) => r.revision === cleared.revision && r.received === 1),
  );
  assert.equal(clearSummary.state, 'cleared');
});

test('login issues an operator token and locks out repeated failures', async (t) => {
  const relay = await startRelay();
  t.after(relay.close);
  const post = (body) =>
    fetch(`${relay.url}/relay/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

  const ok = await post({ password: 'pw', name: 'Tester' });
  assert.equal(ok.status, 200);
  const { token } = await ok.json();
  const session = await fetch(`${relay.url}/relay/auth/session`, { headers: { Authorization: `Bearer ${token}` } });
  assert.deepEqual((await session.json()).name, 'Tester');

  for (let i = 0; i < 5; i += 1) assert.equal((await post({ password: 'nope' })).status, 401);
  assert.equal((await post({ password: 'pw' })).status, 429);
  assert.equal((await fetch(`${relay.url}/relay/incidents`)).status, 401);
});

test('a signed-out or expired session cannot keep sending commands on an open socket', async (t) => {
  const relay = await startRelay();
  t.after(relay.close);
  const token = auth.login('pw', 'Tester', relay.store.venueId);
  const op = await relay.client({ token });

  const out = await fetch(`${relay.url}/relay/auth/logout`, { method: 'POST', headers: { Authorization: `Bearer ${token}` } });
  assert.equal(out.status, 200);
  await waitFor(() => op.disconnected);
  assert.equal(auth.verify(token), null);
  await assert.rejects(relay.client({ token }), /unauthorized/);
});

test('named accounts sign in as themselves and refuse other names', () => {
  const { createAuth, parseAccounts } = require('../lib/auth');
  const named = createAuth({ secret: 's', accounts: parseAccounts('Alice:one,Bob:two') });
  assert.equal(named.verify(named.login('one', 'alice', 'v')).name, 'Alice');
  assert.equal(named.verify(named.login('one', 'alice', 'v')).shared, false);
  assert.equal(named.login('one', 'Bob', 'v'), null);
  assert.equal(named.login('one', 'Mallory', 'v'), null);
  assert.throws(() => parseAccounts('nopassword'), /OPERATOR_ACCOUNTS/);

  let clock = 1000;
  const timed = createAuth({ secret: 's', operatorPassword: 'pw', now: () => clock });
  const token = timed.login('pw', 'Sam', 'v');
  assert.equal(timed.verify(token).shared, true);
  clock += 13 * 60 * 60 * 1000;
  assert.equal(timed.verify(token), null);
});

test('live alerts are refused unless enabled, and the example venue is never ready', async (t) => {
  const { liveReadiness, loadVenue } = require('../lib/venue');
  const example = loadVenue(require('path').join(__dirname, '..', 'config', 'venue.json'));
  assert.ok(liveReadiness(example).some((p) => /isExample/.test(p)));
  assert.deepEqual(liveReadiness({ ...example, isExample: false }), []);
  assert.ok(liveReadiness({ ...example, isExample: false, helpContact: { label: 'x', phone: 'call us' } }).length);

  const relay = await startRelay({ liveEnabled: false });
  t.after(relay.close);
  const op = await relay.operator();
  const session = await waitFor(() => received(op, 'session')[0]);
  assert.equal(session.venue.liveEnabled, false);
  assert.deepEqual(await emitAck(op, 'incident:raise', { hazard: 'FIRE', mode: 'live' }), { ok: false, error: 'live_disabled' });
  assert.equal((await emitAck(op, 'incident:raise', { hazard: 'FIRE', mode: 'drill' })).ok, true);
});

test('a retried no-op never reopens a cleared incident, even after a restart', async (t) => {
  const first = await startRelay();
  const op = await first.operator();
  const raised = (await emitAck(op, 'incident:raise', { hazard: 'FIRE', mode: 'drill', requestId: 'r1' })).incident;
  // A second operator click for the same hazard is accepted as a no-op; its ack is "lost".
  const noop = await emitAck(op, 'incident:raise', { hazard: 'FIRE', mode: 'drill', requestId: 'r2' });
  assert.equal(noop.changed, false);
  await emitAck(op, 'incident:clear', { incidentId: raised.id, requestId: 'c1' });
  await first.close();

  const second = await startRelay({ dir: first.dir });
  t.after(second.close);
  const op2 = await second.operator();
  const retry = await emitAck(op2, 'incident:raise', { hazard: 'FIRE', mode: 'drill', requestId: 'r2' });
  assert.equal(retry.ok, true);
  assert.equal(retry.replayed, true);
  assert.equal(retry.superseded, true);
  assert.equal(second.store.current('drill').state, 'cleared');
  assert.equal(second.store.current('drill').id, raised.id);
});

test('request ids older than the retention window are refused, never treated as new', () => {
  const dir = fs.mkdtempSync(require('path').join(require('os').tmpdir(), 'relay-'));
  let clock = Date.parse('2026-12-07T00:00:00Z');
  const store = new IncidentStore({ dir, venueId: 'v', now: () => new Date(clock) });
  const msg = { evacuate: { title: 't' } };
  const a = store.raise({ hazard: 'FIRE', mode: 'drill', actor: 'A', phaseMessages: msg, requestId: 'a', issuedAt: clock });
  store.clear({ incidentId: a.incident.id, actor: 'A', requestId: 'c', issuedAt: clock });

  clock += 25 * 60 * 60 * 1000;
  // A command issued a day ago whose id has aged out must not act now.
  assert.throws(() => store.raise({ hazard: 'FIRE', mode: 'drill', actor: 'A', phaseMessages: msg, requestId: 'old', issuedAt: clock - 25 * 3600e3 }), /request_expired/);
  // Pruning the first ids on the next commit sets a floor; anything issued before it is refused.
  store.raise({ hazard: 'GENERAL', mode: 'drill', actor: 'A', phaseMessages: msg, requestId: 'b', issuedAt: clock });
  assert.equal(store.state.requests.a, undefined);
  assert.throws(() => store.raise({ hazard: 'FIRE', mode: 'drill', actor: 'A', phaseMessages: msg, requestId: 'a', issuedAt: clock - 25 * 3600e3 }), /request_expired/);
  assert.throws(() => store.raise({ hazard: 'FIRE', mode: 'drill', actor: 'A', phaseMessages: msg, requestId: 'x' }), /invalid_request/);
  // The same id from a different operator is a different command.
  assert.throws(() => store.raise({ hazard: 'GENERAL', mode: 'drill', actor: 'B', phaseMessages: msg, requestId: 'b', issuedAt: clock }), /request_id_reused/);
});

test('sign-out and account removal survive a restart; shared tokens stop once accounts exist', async (t) => {
  const path = require('path');
  const os = require('os');
  const { createAuth, parseAccounts } = require('../lib/auth');

  const relay = await startRelay();
  t.after(relay.close);
  const sharedToken = auth.issue({ role: 'operator', name: 'anyone', shared: true, venueId: relay.store.venueId });
  await assert.rejects(relay.client({ token: sharedToken }), /unauthorized/);

  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'auth-')), 'revoked.json');
  const before = createAuth({ secret: 's', accounts: parseAccounts('Alice:one,Bob:two'), revocationFile: file });
  const alice = before.login('one', 'Alice', 'v');
  const bob = before.login('two', 'Bob', 'v');
  before.revoke(alice);
  // Restart with the same secret, and Bob removed from OPERATOR_ACCOUNTS.
  const after = createAuth({ secret: 's', accounts: parseAccounts('Alice:one'), revocationFile: file });
  assert.equal(after.verify(alice), null, 'a sign-out is still in force after a restart');
  assert.equal(after.verify(bob), null, 'a removed account can not keep using its token');
  assert.ok(after.verify(after.login('one', 'Alice', 'v')));
});

test('a shared-password operator can not raise a live alert', async (t) => {
  const { createAuth } = require('../lib/auth');
  const sharedAuth = createAuth({ secret: 's2', operatorPassword: 'pw' });
  const relay = await startRelay({ authOverride: sharedAuth });
  t.after(relay.close);
  const op = await relay.client({ token: sharedAuth.login('pw', 'Sam', relay.store.venueId) });
  assert.equal((await emitAck(op, 'incident:raise', { hazard: 'FIRE', mode: 'live', requestId: 'l' })).error, 'named_account_required');
  assert.equal((await emitAck(op, 'incident:raise', { hazard: 'FIRE', mode: 'drill', requestId: 'd' })).ok, true);
});

test('an idle operator socket is dropped when its session expires', async (t) => {
  const relay = await startRelay();
  t.after(relay.close);
  const token = auth.issue({ role: 'operator', name: 'Tester', shared: false, venueId: relay.store.venueId });
  const claims = auth.verify(token);
  // Re-sign a token that expires in 150 ms.
  const crypto = require('crypto');
  const body = Buffer.from(JSON.stringify({ ...claims, exp: Date.now() + 150 })).toString('base64url');
  const sig = crypto.createHmac('sha256', 'test-secret').update(body).digest('base64url');
  const op = await relay.client({ token: `${body}.${sig}` });
  await waitFor(() => op.disconnected, 2000);
  assert.ok(received(op, 'session-ended').length >= 1);
});

test('an earthquake starts in shelter and only the operator sends people out', async (t) => {
  const relay = await startRelay();
  t.after(relay.close);
  const op = await relay.operator();
  const phone = await relay.client({ clientType: 'attendee', audience: 'drill' });
  const { incident } = await emitAck(op, 'incident:raise', { hazard: 'EARTHQUAKE', mode: 'drill', requestId: 'q' });
  assert.equal(incident.phase, 'shelter');
  assert.equal(incident.message.venueRevision.length, 12, 'the venue file version is frozen into the incident');

  const moved = await emitAck(op, 'incident:phase', { incidentId: incident.id, phase: 'evacuate', requestId: 'p' });
  assert.equal(moved.incident.phase, 'evacuate');
  assert.equal(moved.incident.revision, incident.revision + 1);
  await waitFor(() => received(phone, 'incident').some((i) => i.phase === 'evacuate'));
  const back = await emitAck(op, 'incident:phase', { incidentId: incident.id, phase: 'shelter', requestId: 'p2' });
  assert.equal(back.error, 'invalid_phase');
});

test('live readiness checks assembly point ids, coordinates and step-free access', () => {
  const { liveReadiness } = require('../lib/venue');
  const { venue } = require('./helpers');
  const base = { ...venue, isExample: false };
  assert.deepEqual(liveReadiness(base), []);
  const bad = { ...base, assemblyPoints: [{ id: 'a', name: 'A', latitude: 200, longitude: 0, accessible: false }, { id: 'a', name: 'B', latitude: 0, longitude: 0 }] };
  const problems = liveReadiness(bad).join(' | ');
  assert.match(problems, /out of range/);
  assert.match(problems, /used twice/);
  assert.match(problems, /accessible: true\/false/);
  assert.match(problems, /step-free/);
});

test('a temp file left by a crash mid-write does not affect the saved state', async (t) => {
  const first = await startRelay();
  const op = await first.operator();
  const raised = await emitAck(op, 'incident:raise', { hazard: 'FIRE', mode: 'live', requestId: 'a' });
  await first.close();
  fs.writeFileSync(`${first.store.stateFile}.tmp`, '{"revision": 99, "current": {"li');

  const second = await startRelay({ dir: first.dir });
  t.after(second.close);
  assert.equal(second.store.current('live').id, raised.incident.id);
  const op2 = await second.operator();
  const cleared = await emitAck(op2, 'incident:clear', { incidentId: raised.incident.id, requestId: 'b' });
  assert.equal(cleared.changed, true);
  assert.equal(JSON.parse(fs.readFileSync(second.store.stateFile, 'utf8')).current.live.state, 'cleared');
});

test('a torn audit line is skipped and the next entry starts on its own line', async (t) => {
  const relay = await startRelay();
  t.after(relay.close);
  const op = await relay.operator();
  await emitAck(op, 'incident:raise', { hazard: 'FIRE', mode: 'live', requestId: 'a' });
  fs.appendFileSync(relay.store.auditFile, '{"at":"2026-01-01T00:00:00Z","action":"ra');
  await emitAck(op, 'incident:raise', { hazard: 'FIRE', mode: 'drill', requestId: 'b' });
  const audit = relay.store.recentAudit();
  assert.deepEqual(audit.map((e) => e.mode), ['live', 'drill']);
});

test('health is 503 while state cannot be saved or audit entries are stuck', async (t) => {
  const relay = await startRelay();
  t.after(relay.close);
  const health = () => fetch(`${relay.url}/relay/health`).then(async (r) => ({ status: r.status, body: await r.json() }));
  assert.equal((await health()).status, 200);

  const op = await relay.operator();
  const openSync = fs.openSync;
  const append = t.mock.method(fs, 'openSync', (file, ...rest) => {
    if (String(file).endsWith('.jsonl')) throw new Error('audit disk full');
    return openSync(file, ...rest);
  });
  await emitAck(op, 'incident:raise', { hazard: 'FIRE', mode: 'drill', requestId: 'a' });
  const stuck = await health();
  assert.equal(stuck.status, 503);
  assert.equal(stuck.body.audit.pending, 1);
  append.mock.restore();
  assert.equal((await health()).status, 200); // the check retries the append itself

  const sync = t.mock.method(fs, 'fsyncSync', () => {
    throw new Error('read-only file system');
  });
  const broken = await health();
  sync.mock.restore();
  assert.equal(broken.status, 503);
  assert.equal(broken.body.storage.ok, false);
});

test('the backup script copies state, audit and sign-outs and refuses a corrupt state file', async (t) => {
  const os = require('os');
  const path = require('path');
  const { backup } = require('../scripts/backup');
  const relay = await startRelay();
  t.after(relay.close);
  const op = await relay.operator();
  await emitAck(op, 'incident:raise', { hazard: 'FIRE', mode: 'drill', requestId: 'a' });
  const dest = fs.mkdtempSync(path.join(os.tmpdir(), 'backup-'));
  const out = backup(relay.dir, dest);
  assert.ok(out.files.some((f) => f.startsWith('incidents-')) && out.files.some((f) => f.startsWith('audit-')));
  const manifest = JSON.parse(fs.readFileSync(path.join(out.dest, 'manifest.json'), 'utf8'));
  assert.equal(Object.keys(manifest.files).length, out.files.length);

  fs.writeFileSync(relay.store.stateFile, '{"revision":');
  assert.throws(() => backup(relay.dir, dest), /JSON/);
});

test('a commit during a backup gives a coherent checkpoint or no backup at all', async (t) => {
  const os = require('os');
  const path = require('path');
  const { backup } = require('../scripts/backup');
  const relay = await startRelay();
  t.after(relay.close);
  const op = await relay.operator();
  const raised = await emitAck(op, 'incident:raise', { hazard: 'FIRE', mode: 'drill' });
  const dest = fs.mkdtempSync(path.join(os.tmpdir(), 'backup-'));

  // A clear lands between the first read of the state file and the read of the audit log.
  let injected = false;
  const readFile = (file) => {
    if (!injected && file.endsWith('.jsonl')) {
      injected = true;
      relay.store.clear({ incidentId: raised.incident.id, actor: 'Tester', requestId: 'mid-backup', issuedAt: Date.now() });
    }
    return fs.readFileSync(file);
  };
  const out = backup(relay.dir, dest, { readFile });
  assert.ok(injected);
  const state = JSON.parse(fs.readFileSync(path.join(out.dest, path.basename(relay.store.stateFile)), 'utf8'));
  assert.equal(state.current.drill.state, 'cleared');
  assert.equal(out.manifest.revision, state.revision);
  const audit = fs.readFileSync(path.join(out.dest, path.basename(relay.store.auditFile)), 'utf8');
  assert.match(audit, /"action":"clear"/);

  // State that changes on every attempt is refused, and nothing that looks like a backup is left.
  let n = 0;
  const churn = (file) => (file.endsWith('.json') && file.includes('incidents-') ? Buffer.from(JSON.stringify({ revision: (n += 1) })) : fs.readFileSync(file));
  const before = fs.readdirSync(dest);
  assert.throws(() => backup(relay.dir, dest, { readFile: churn }), /kept changing/);
  assert.deepEqual(fs.readdirSync(dest), before);
  assert.throws(() => backup(relay.dir, path.join(relay.dir, 'backups')), /inside the data folder/);
});

test('restore refuses damaged, partial, outdated and in-use cases, and keeps what it replaces', async (t) => {
  const os = require('os');
  const path = require('path');
  const { backup } = require('../scripts/backup');
  const { restore } = require('../scripts/restore');
  const { holdDataLock } = require('../lib/dataLock');
  const relay = await startRelay();
  t.after(relay.close);
  const op = await relay.operator();
  const raised = await emitAck(op, 'incident:raise', { hazard: 'FIRE', mode: 'drill' });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'backup-'));
  const good = backup(relay.dir, root, { now: new Date('2026-01-01T00:00:00Z') });
  const stateName = path.basename(relay.store.stateFile);

  const copy = (mutate) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bad-'));
    fs.cpSync(good.dest, dir, { recursive: true });
    mutate(dir);
    return dir;
  };
  const target = () => fs.mkdtempSync(path.join(os.tmpdir(), 'target-'));

  assert.throws(() => restore(copy((d) => fs.appendFileSync(path.join(d, stateName), ' ')), target()), /checksum/);
  assert.throws(() => restore(copy((d) => fs.rmSync(path.join(d, path.basename(relay.store.auditFile)))), target()), /missing/);
  assert.throws(() => restore(copy((d) => fs.rmSync(path.join(d, 'manifest.json'))), target()), /manifest/);
  assert.throws(() => restore(copy((d) => fs.writeFileSync(path.join(d, 'stray.txt'), 'x')), target()), /not in the manifest/);
  const escape = copy((d) => {
    const m = JSON.parse(fs.readFileSync(path.join(d, 'manifest.json')));
    m.files['incidents-../../evil.json'] = m.files[stateName];
    fs.writeFileSync(path.join(d, 'manifest.json'), JSON.stringify(m));
  });
  assert.throws(() => restore(escape, target()), /unexpected file name/);
  assert.throws(() => restore(good.dest, target(), { venue: 'other-venue' }), /venue/);

  // The relay holds the live folder's lock: restore must not write under it.
  const locked = target();
  const lock = holdDataLock(locked);
  // Our own pid never counts as another holder, so pretend the lock is a different live process.
  const lockFile = path.join(locked, 'relay.lock');
  fs.writeFileSync(lockFile, JSON.stringify({ pid: process.ppid, host: require('os').hostname() }));
  assert.throws(() => restore(good.dest, locked), /still using/);
  lock.release();
  fs.rmSync(lockFile, { force: true });

  // The data folder moved on after the backup: going back needs --allow-older.
  assert.equal((await emitAck(op, 'incident:clear', { incidentId: raised.incident.id })).ok, true);
  const live = fs.mkdtempSync(path.join(os.tmpdir(), 'live-'));
  fs.cpSync(relay.dir, live, { recursive: true });
  fs.rmSync(path.join(live, 'relay.lock'), { force: true });
  assert.throws(() => restore(good.dest, live), /allow-older/);
  const out = restore(good.dest, live, { allowOlder: true });
  assert.equal(JSON.parse(fs.readFileSync(path.join(live, stateName))).revision, good.manifest.revision);
  assert.ok(fs.existsSync(path.join(out.kept, stateName)));
  assert.ok(!fs.readdirSync(live).some((f) => f.startsWith('.restore-')));
});

test('a restored backup starts a new relay with the same incidents and audit', async (t) => {
  const os = require('os');
  const path = require('path');
  const { backup } = require('../scripts/backup');
  const { restore } = require('../scripts/restore');
  const relay = await startRelay();
  const op = await relay.operator();
  const raised = await emitAck(op, 'incident:raise', { hazard: 'EARTHQUAKE', mode: 'drill' });
  await emitAck(op, 'incident:phase', { incidentId: raised.incident.id, phase: 'evacuate' });
  const snapshot = relay.store.snapshot();
  const audit = relay.store.recentAudit();
  const out = backup(relay.dir, fs.mkdtempSync(path.join(os.tmpdir(), 'backup-')));
  await relay.close();

  const fresh = fs.mkdtempSync(path.join(os.tmpdir(), 'restored-'));
  const started = process.hrtime.bigint();
  restore(out.dest, fresh);
  const ms = Number(process.hrtime.bigint() - started) / 1e6;
  const again = await startRelay({ dir: fresh });
  t.after(again.close);
  assert.deepEqual(again.store.snapshot(), snapshot);
  assert.deepEqual(again.store.recentAudit(), audit);
  const op2 = await again.operator();
  const cleared = await emitAck(op2, 'incident:clear', { incidentId: raised.incident.id });
  assert.equal(cleared.ok, true);
  assert.ok(ms < 1000, `restore took ${ms} ms`);
});

test('the data lock admits one relay per folder and takes over a stale one', () => {
  const os = require('os');
  const path = require('path');
  const { holdDataLock, lockHolder, STALE_MS } = require('../lib/dataLock');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lock-'));
  const file = path.join(dir, 'relay.lock');

  fs.writeFileSync(file, JSON.stringify({ pid: process.ppid, host: os.hostname() })); // live process on this host
  assert.throws(() => holdDataLock(dir), /Another relay/);

  fs.writeFileSync(file, JSON.stringify({ pid: 1234, host: 'other-host' })); // fresh heartbeat elsewhere
  assert.throws(() => holdDataLock(dir), /Another relay/);
  assert.equal(lockHolder(dir, Date.now() + STALE_MS + 1), null); // same lock once its heartbeat is old

  const old = new Date(Date.now() - STALE_MS - 1000);
  fs.utimesSync(file, old, old);
  const lock = holdDataLock(dir);
  assert.equal(JSON.parse(fs.readFileSync(file)).pid, process.pid);
  lock.release();
  assert.ok(!fs.existsSync(file));
});

test('each phase has its own server-chosen wording, for late joiners and after a restart', async (t) => {
  const first = await startRelay();
  const op = await first.operator();
  const { incident } = await emitAck(op, 'incident:raise', { hazard: 'EARTHQUAKE', mode: 'drill', requestId: 'q1' });
  assert.match(incident.message.headline, /Drop, cover/);

  const moved = (await emitAck(op, 'incident:phase', { incidentId: incident.id, phase: 'evacuate', requestId: 'q2' })).incident;
  assert.doesNotMatch(JSON.stringify([moved.message.headline, moved.message.body, moved.message.speech]), /Drop, cover|Stay where you are/);
  assert.equal(moved.message.headline, moved.phaseMessages.evacuate.headline);
  assert.equal(moved.message.venueRevision, incident.message.venueRevision, 'wording comes from the venue revision frozen at raise');

  const late = await first.client({ clientType: 'attendee', audience: 'drill' });
  const snap = await waitFor(() => received(late, 'incident-snapshot')[0]);
  assert.deepEqual(snap[0].message, moved.message);
  await first.close();

  const second = await startRelay({ dir: first.dir });
  const rejoined = await second.client({ clientType: 'billboard', audience: 'drill' });
  const after = await waitFor(() => received(rejoined, 'incident-snapshot')[0]);
  assert.deepEqual(after[0].message, moved.message);

  const op2 = await second.operator();
  const cleared = (await emitAck(op2, 'incident:clear', { incidentId: incident.id, requestId: 'q3' })).incident;
  assert.equal(cleared.message.title, 'All clear');
  assert.ok(cleared.message.showForSeconds > 0);
  await second.close();
});

test('an incident saved without phase wording is never moved on by guessing', async (t) => {
  const relay = await startRelay();
  t.after(relay.close);
  // An incident in the shape the relay saved before phase wording was stored.
  const legacy = { id: 'old', venueId: 'v', revision: 1, state: 'active', mode: 'drill', hazard: 'EARTHQUAKE', phase: 'shelter', message: { headline: 'Drop, cover and hold on' } };
  relay.store.state.current.drill = legacy;
  const op = await relay.operator();
  const res = await emitAck(op, 'incident:phase', { incidentId: 'old', phase: 'evacuate', requestId: 'l1' });
  assert.equal(res.error, 'phase_message_missing');
  assert.equal(relay.store.current('drill').phase, 'shelter');
  const cleared = await emitAck(op, 'incident:clear', { incidentId: 'old', requestId: 'l2' });
  assert.equal(cleared.incident.state, 'cleared', 'it can still be ended');
});

test('a venue file without evacuate or all-clear wording is refused at load', () => {
  const path = require('path');
  const os = require('os');
  const { loadVenue } = require('../lib/venue');
  const good = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'config', 'venue.json'), 'utf8'));
  const write = (venue) => {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'venue-')), 'venue.json');
    fs.writeFileSync(file, JSON.stringify(venue));
    return file;
  };
  const noEvacuate = structuredClone(good);
  delete noEvacuate.messages.EARTHQUAKE.evacuate;
  assert.throws(() => loadVenue(write(noEvacuate)), /EARTHQUAKE\.evacuate/);
  const noAllClear = structuredClone(good);
  delete noAllClear.messages.ALL_CLEAR;
  assert.throws(() => loadVenue(write(noAllClear)), /ALL_CLEAR/);
});

test('enrolled screens join with a one-time code, never a key in the URL, and form the expected count', async (t) => {
  const relay = await startRelay({ managedDisplays: [{ id: 'lobby-1', audience: 'live' }, { id: 'gate-2', audience: 'live' }] });
  t.after(relay.close);
  // A rostered id without a session can not connect, so a browser tab can not borrow it.
  await assert.rejects(relay.client({ clientType: 'billboard', deviceId: 'lobby-1' }), /display_not_enrolled/);
  await assert.rejects(relay.client({ clientType: 'billboard', deviceId: 'lobby-1', deviceSession: 'guess' }), /display_not_enrolled/);

  const token = auth.login('pw', 'Tester', 'latrobe-agora');
  const post = (route, body, headers = {}) =>
    fetch(`${relay.url}/relay${route}`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
  assert.equal((await post('/displays/lobby-1/enrollment', {})).status, 401, 'only operators make codes');
  assert.equal((await post('/displays/nope/enrollment', {}, { Authorization: `Bearer ${token}` })).status, 404);
  const { code } = await (await post('/displays/lobby-1/enrollment', {}, { Authorization: `Bearer ${token}` })).json();
  const first = await (await post('/displays/enroll', { code })).json();
  assert.equal(first.deviceId, 'lobby-1');
  assert.equal((await post('/displays/enroll', { code })).status, 401, 'a code works once');
  assert.ok(!fs.readFileSync(relay.registry.file, 'utf8').includes(first.session), 'only a hash is saved');

  const lobby = await relay.client({ clientType: 'billboard', deviceId: 'lobby-1', deviceSession: first.session });
  const op = await relay.operator();
  const roster = await waitFor(() => received(op, 'managed-displays').at(-1));
  assert.deepEqual(roster.map((d) => [d.id, d.enrolled]), [['lobby-1', true], ['gate-2', false]]);

  const { incident } = await emitAck(op, 'incident:raise', { hazard: 'FIRE', mode: 'live', requestId: 'm' });
  await waitFor(() => received(lobby, 'incident').length);
  lobby.emit('incident:receipt', { incidentId: incident.id, revision: incident.revision, stage: 'rendered' });
  const summary = await waitFor(() => received(op, 'incident-receipts').find((r) => r.managed?.rendered === 1));
  assert.deepEqual(summary.managed, { expected: 2, rendered: 1, visible: 0, missing: ['gate-2'], late: [], offline: ['gate-2'] });
});

test('re-enrolling or revoking a screen ends its old session at once and after a restart', async (t) => {
  const managedDisplays = [{ id: 'lobby-1', audience: 'live' }];
  const first = await startRelay({ managedDisplays });
  const oldAuth = await first.enrollDisplay('lobby-1');
  const old = await first.client(oldAuth);
  const newAuth = await first.enrollDisplay('lobby-1');
  await waitFor(() => !old.connected);
  await assert.rejects(first.client(oldAuth), /display_not_enrolled/);
  await first.client(newAuth);
  await first.close();

  const second = await startRelay({ dir: first.dir, managedDisplays });
  t.after(second.close);
  const again = await second.client(newAuth); // the session survives a restart
  const token = auth.login('pw', 'Tester', 'latrobe-agora');
  const res = await fetch(`${second.url}/relay/displays/lobby-1/revoke`, { method: 'POST', headers: { Authorization: `Bearer ${token}` } });
  assert.equal(res.status, 200);
  await waitFor(() => !again.connected);
  await assert.rejects(second.client(newAuth), /display_not_enrolled/);
});

test('the enrolled roster is fixed at raise: offline screens stay missing, also after a restart', async (t) => {
  const managedDisplays = [
    { id: 'lobby-1', audience: 'drill' },
    { id: 'gate-2', audience: 'drill' },
    { id: 'hall-3', audience: 'live' },
  ];
  const first = await startRelay({ managedDisplays });
  const lobbyAuth = await first.enrollDisplay('lobby-1');
  // An enrolled screen can not join the other channel.
  await assert.rejects(first.client({ ...lobbyAuth, audience: 'live' }), /wrong_audience/);
  // gate-2 never connects. lobby-1 is the only drill screen online.
  const lobby = await first.client(lobbyAuth);
  const phone = await first.client({ clientType: 'attendee', audience: 'drill', deviceId: 'phone-1' });
  const op = await first.operator();

  const { incident } = await emitAck(op, 'incident:raise', { hazard: 'FIRE', mode: 'drill', requestId: 'f1' });
  assert.deepEqual(incident.expectedDevices, ['lobby-1', 'gate-2']);
  await waitFor(() => received(lobby, 'incident').length);
  lobby.emit('incident:receipt', { incidentId: incident.id, revision: incident.revision, stage: 'rendered' });
  lobby.emit('incident:receipt', { incidentId: incident.id, revision: incident.revision, stage: 'visible' });
  phone.emit('incident:receipt', { incidentId: incident.id, revision: incident.revision, stage: 'rendered' });
  const summary = await waitFor(() => received(op, 'incident-receipts').find((r) => r.managed?.visible === 1 && r.rendered === 1));
  assert.deepEqual(summary.managed, { expected: 2, rendered: 1, visible: 1, missing: ['gate-2'], late: [], offline: ['gate-2'] }, 'not 1/1');
  assert.deepEqual(summary.byType, { attendee: { received: 0, rendered: 1, visible: 0 } }, 'enrolled screens are not counted as anonymous browsers');

  // lobby-1 goes offline mid-drill: the next revision still expects it.
  lobby.disconnect();
  const cleared = (await emitAck(op, 'incident:clear', { incidentId: incident.id, requestId: 'f2' })).incident;
  const clearSummary = await waitFor(() => received(op, 'incident-receipts').find((r) => r.revision === cleared.revision));
  assert.deepEqual(clearSummary.managed.missing, ['lobby-1', 'gate-2']);
  // Each revision keeps its own result: the raise was drawn on lobby-1, the clear on nothing.
  assert.deepEqual(clearSummary.revisions.map((r) => [r.revision, r.managed.rendered]), [[incident.revision, 1], [cleared.revision, 0]]);

  // The phone draws the old revision after the clear: it counts, marked late, and never as the clear.
  phone.emit('incident:receipt', { incidentId: incident.id, revision: incident.revision, stage: 'rendered' });
  const gate = await first.client(await first.enrollDisplay('gate-2'));
  gate.emit('incident:receipt', { incidentId: incident.id, revision: incident.revision, stage: 'rendered' });
  const late = await waitFor(() => received(op, 'incident-receipts').find((r) => r.revisions[0].managed.late.length));
  assert.deepEqual(late.revisions[0].managed.late, ['gate-2']);
  assert.deepEqual(late.managed.missing, ['lobby-1', 'gate-2'], 'a late draw of the alert is not a receipt for the clear');
  await first.close();

  // After a restart the operator still sees every rostered screen.
  const second = await startRelay({ dir: first.dir, managedDisplays });
  t.after(second.close);
  const op2 = await second.operator();
  const restored = await waitFor(() => received(op2, 'incident-receipts').find((r) => r.incidentId === incident.id));
  assert.deepEqual(restored.managed.missing, ['lobby-1', 'gate-2']);
  // What screens reported before the restart is kept: lobby-1 drew the alert and is offline now, which is not "missing".
  const raiseResult = restored.revisions.find((r) => r.revision === incident.revision).managed;
  assert.deepEqual([raiseResult.rendered, raiseResult.visible, raiseResult.missing, raiseResult.late, raiseResult.offline],
    [2, 1, [], ['gate-2'], ['lobby-1', 'gate-2']]);
});

test('MANAGED_DISPLAYS lists screen ids only, on the live roster unless marked :drill', () => {
  const { parseManagedDisplays } = require('../socket/socketHandler');
  assert.deepEqual(parseManagedDisplays('lobby-1, gate-2:drill'), [
    { id: 'lobby-1', audience: 'live' },
    { id: 'gate-2', audience: 'drill' },
  ]);
  assert.throws(() => parseManagedDisplays('lobby-1:secretkey'), /no longer set here/, 'old id:key entries are refused, not silently ignored');
  assert.throws(() => parseManagedDisplays('lobby-1:k:drill'), /no longer set here/);
  assert.throws(() => parseManagedDisplays('a,a'), /twice/);
});

test('commands need the current envelope: old or malformed clients are refused and nothing changes', async (t) => {
  const relay = await startRelay();
  t.after(relay.close);
  const op = await relay.operator();
  const now = Date.now();
  // A dashboard from before the contract sends no version and may send no request id.
  assert.deepEqual(await emitRaw(op, 'incident:raise', { hazard: 'FIRE', mode: 'drill' }), { ok: false, error: 'unsupported_client' });
  assert.deepEqual(await emitRaw(op, 'incident:raise', { v: 2, hazard: 'FIRE', mode: 'drill', requestId: 'a', issuedAt: now }), { ok: false, error: 'unsupported_client' });
  assert.deepEqual(await emitRaw(op, 'incident:raise', { v: 1, hazard: 'FIRE', mode: 'drill', issuedAt: now }), { ok: false, error: 'invalid_request' });
  assert.deepEqual(await emitRaw(op, 'incident:raise', { v: 1, hazard: 'FIRE', mode: 'drill', requestId: 'x'.repeat(81), issuedAt: now }), { ok: false, error: 'invalid_request' });
  assert.deepEqual(await emitRaw(op, 'incident:raise', { v: 1, hazard: 'FIRE', mode: 'drill', requestId: 'bad id', issuedAt: now }), { ok: false, error: 'invalid_request' });
  assert.deepEqual(await emitRaw(op, 'incident:clear', { incidentId: 'x', requestId: 'c' }), { ok: false, error: 'unsupported_client' });
  assert.deepEqual(await emitRaw(op, 'incident:phase', { v: 1, incidentId: 'x', phase: 'evacuate', requestId: 'p' }), { ok: false, error: 'invalid_request' });
  assert.equal(relay.store.current('drill'), null);
  assert.equal(relay.store.state.revision, 0);
});

test('the time window is on the relay clock: a skewed client is told, never half-applied', async (t) => {
  const relay = await startRelay();
  t.after(relay.close);
  const op = await relay.operator();
  const session = await waitFor(() => received(op, 'session')[0]);
  assert.ok(Math.abs(session.serverTime - Date.now()) < 5000, 'the session carries the relay clock');
  assert.equal(session.commandVersion, 1);

  const ahead = await emitAck(op, 'incident:raise', { hazard: 'FIRE', mode: 'drill', requestId: 'ahead', issuedAt: Date.now() + 10 * 60e3 });
  assert.deepEqual(ahead, { ok: false, error: 'clock_skew' });
  const behind = await emitAck(op, 'incident:raise', { hazard: 'FIRE', mode: 'drill', requestId: 'behind', issuedAt: Date.now() - 10 * 60e3 });
  assert.deepEqual(behind, { ok: false, error: 'request_expired' });
  assert.equal(relay.store.current('drill'), null);
  // Inside the window it applies.
  const ok = await emitAck(op, 'incident:raise', { hazard: 'FIRE', mode: 'drill', requestId: 'fine', issuedAt: Date.now() - 4 * 60e3 });
  assert.equal(ok.changed, true);
});

test('a lost acknowledgement is retried with the same id and confirmed without a second change', async (t) => {
  const relay = await startRelay();
  t.after(relay.close);
  const op = await relay.operator();
  const issuedAt = Date.now();
  // The relay commits, but the answer never reaches the dashboard.
  op.emit('incident:raise', { v: 1, hazard: 'FIRE', mode: 'drill', requestId: 'lost-ack', issuedAt });
  await waitFor(() => relay.store.current('drill'));
  const raisedRevision = relay.store.current('drill').revision;

  const retry = await emitAck(op, 'incident:raise', { hazard: 'FIRE', mode: 'drill', requestId: 'lost-ack', issuedAt });
  assert.equal(retry.ok, true);
  assert.equal(retry.changed, true, 'the action did change things, on the first attempt');
  assert.equal(retry.replayed, true);
  assert.equal(relay.store.state.revision, raisedRevision, 'no second transition');
  assert.equal(relay.store.recentAudit().filter((e) => e.action === 'raise').length, 1);

  // A request that never arrived is simply applied by its retry.
  const clear = await emitAck(op, 'incident:clear', { incidentId: retry.incident.id, requestId: 'never-arrived', issuedAt: Date.now() - 1000 });
  assert.equal(clear.changed, true);
  assert.equal(clear.replayed, undefined);
});

test('concurrent staff actions resolve to one consistent history', async (t) => {
  const relay = await startRelay();
  t.after(relay.close);
  const [a, b] = await Promise.all([relay.operator(), relay.operator()]);

  // Two operators raise different hazards at once: exactly one wins, the other is told what is active.
  const raises = await Promise.all([
    emitAck(a, 'incident:raise', { hazard: 'EARTHQUAKE', mode: 'drill' }),
    emitAck(b, 'incident:raise', { hazard: 'FIRE', mode: 'drill' }),
  ]);
  assert.equal(raises.filter((r) => r.changed).length, 1);
  const loser = raises.find((r) => !r.ok);
  assert.equal(loser.error, 'active_incident_exists');
  const incident = relay.store.current('drill');
  assert.equal(loser.incident.id, incident.id);

  // Two clears at once: one clears, the other is an accepted no-op on the same revision.
  const clears = await Promise.all([
    emitAck(a, 'incident:clear', { incidentId: incident.id }),
    emitAck(b, 'incident:clear', { incidentId: incident.id }),
  ]);
  assert.deepEqual(clears.map((r) => r.changed).sort(), [false, true]);
  assert.equal(clears[0].incident.revision, clears[1].incident.revision);

  // A phase change racing a clear either lands before it or is refused; it never reopens the incident.
  const quake = (await emitAck(a, 'incident:raise', { hazard: 'EARTHQUAKE', mode: 'drill' })).incident;
  const [phase, clear] = await Promise.all([
    emitAck(a, 'incident:phase', { incidentId: quake.id, phase: 'evacuate' }),
    emitAck(b, 'incident:clear', { incidentId: quake.id }),
  ]);
  assert.equal(clear.changed, true);
  assert.ok(phase.ok ? phase.incident.revision < clear.incident.revision : phase.error === 'incident_cleared');
  assert.equal(relay.store.current('drill').state, 'cleared');
  const revisions = relay.store.recentAudit().map((e) => e.revision);
  assert.deepEqual(revisions, [...revisions].sort((x, y) => x - y), 'revisions only move forward');
});

test('a retry after a relay restart gets the saved outcome; a stale clear or phase is refused, not applied elsewhere', async (t) => {
  const first = await startRelay();
  const op = await first.operator();
  const issuedAt = Date.now();
  const raised = (await emitAck(op, 'incident:raise', { hazard: 'EARTHQUAKE', mode: 'drill', requestId: 'keep', issuedAt })).incident;
  await first.close();

  const second = await startRelay({ dir: first.dir });
  t.after(second.close);
  const op2 = await second.operator();
  const again = await emitAck(op2, 'incident:raise', { hazard: 'EARTHQUAKE', mode: 'drill', requestId: 'keep', issuedAt });
  assert.equal(again.replayed, true);
  assert.equal(again.incident.id, raised.id);

  // Someone replaces the drill. A clear or phase aimed at the old one does not touch the new one.
  const fire = (await emitAck(op2, 'incident:raise', { hazard: 'FIRE', mode: 'drill', replaces: raised.id })).incident;
  assert.equal((await emitAck(op2, 'incident:clear', { incidentId: raised.id })).error, 'not_found');
  assert.equal((await emitAck(op2, 'incident:phase', { incidentId: raised.id, phase: 'evacuate' })).error, 'not_found');
  assert.equal(second.store.current('drill').id, fire.id);
  assert.equal(second.store.current('drill').state, 'active');
});

test('retries of raise, phase and clear answer only the requester: no incident or receipt event for anyone', async (t) => {
  const first = await startRelay();
  t.after(first.close); // closing twice is harmless; this one runs if an assertion fails first
  const op = await first.operator();
  const issuedAt = Date.now();
  const send = (o, event, data, requestId) => emitAck(o, event, { ...data, requestId, issuedAt });
  const raised = (await send(op, 'incident:raise', { hazard: 'EARTHQUAKE', mode: 'drill' }, 'r1')).incident;
  await send(op, 'incident:phase', { incidentId: raised.id, phase: 'evacuate' }, 'p1');
  await send(op, 'incident:clear', { incidentId: raised.id }, 'c1');

  const quiet = async (relay, o) => {
    const display = await relay.client({ clientType: 'attendee', audience: 'drill' });
    const watcher = await relay.operator();
    await waitFor(() => received(display, 'incident-snapshot'));
    await waitFor(() => received(watcher, 'incident-snapshot'));
    display.inbox.length = 0;
    watcher.inbox.length = 0;
    const r = await send(o, 'incident:raise', { hazard: 'EARTHQUAKE', mode: 'drill' }, 'r1');
    const p = await send(o, 'incident:phase', { incidentId: raised.id, phase: 'evacuate' }, 'p1');
    const c = await send(o, 'incident:clear', { incidentId: raised.id }, 'c1');
    assert.deepEqual([r, p, c].map((x) => [x.replayed, x.superseded]), [[true, true], [true, true], [true, undefined]]);
    await new Promise((resolve) => setTimeout(resolve, 100));
    const events = [...display.inbox, ...watcher.inbox].map((m) => m.event).filter((e) => e === 'incident' || e === 'incident-receipts');
    assert.deepEqual(events, [], 'a replay republished state');
  };
  await quiet(first, op);
  await first.close();

  const second = await startRelay({ dir: first.dir });
  t.after(second.close);
  await quiet(second, await second.operator());
  assert.equal(second.store.current('drill').state, 'cleared');
});

test('the relay sets the all-clear deadline at clear, from the venue time', async (t) => {
  const relay = await startRelay();
  t.after(relay.close);
  const op = await relay.operator();
  const raised = (await emitAck(op, 'incident:raise', { hazard: 'FIRE', mode: 'drill' })).incident;
  const { incident } = await emitAck(op, 'incident:clear', { incidentId: raised.id });
  assert.equal(Date.parse(incident.allClearUntil) - Date.parse(incident.clearedAt), require("./helpers").venue.allClearSeconds * 1000);
});

test('a restore interrupted at any switch step recovers to the complete old or new state, never an empty one', async (t) => {
  const os = require('os');
  const path = require('path');
  const { backup } = require('../scripts/backup');
  const { restore, recover, MARKER } = require('../scripts/restore');
  const relay = await startRelay();
  t.after(relay.close);
  const op = await relay.operator();
  const raised = (await emitAck(op, 'incident:raise', { hazard: 'EARTHQUAKE', mode: 'drill' })).incident;
  const out = backup(relay.dir, fs.mkdtempSync(path.join(os.tmpdir(), 'backup-')));
  await emitAck(op, 'incident:phase', { incidentId: raised.id, phase: 'evacuate' }); // the folder moves past the backup
  const oldSnapshot = relay.store.snapshot();
  const newDrill = JSON.parse(fs.readFileSync(path.join(out.dest, path.basename(relay.store.stateFile)))).current.drill;

  const copyOfLive = () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'live-'));
    fs.cpSync(relay.dir, dir, { recursive: true });
    return dir;
  };
  const boom = () => {
    throw new Error('injected crash');
  };
  const reopen = (dir) => new (require('../lib/incidentStore').IncidentStore)({ dir, venueId: relay.store.venueId }).snapshot();

  // 1. Crash after installing one new file.
  let moved = 0;
  const a = copyOfLive();
  assert.throws(() => restore(out.dest, a, { allowOlder: true, hooks: { beforeInstall: () => { if ((moved += 1) === 2) boom(); } } }), /injected/);
  assert.ok(fs.existsSync(path.join(a, MARKER)), 'the marker stops a relay starting on a half-switched folder');
  assert.deepEqual(recover(a), { recovered: true, rolledBack: false });
  assert.deepEqual(reopen(a).drill, newDrill);
  assert.ok(!fs.existsSync(path.join(a, MARKER)));

  // 2. An interruption before activation leaves the original files in place.
  const b = copyOfLive();
  assert.throws(() => restore(out.dest, b, { allowOlder: true, hooks: { beforeActivate: boom } }), /injected/);
  assert.deepEqual(reopen(b), oldSnapshot);
  recover(b);
  assert.deepEqual(reopen(b).drill, newDrill);

  // 3. The staged copy is lost before the switch: recovery puts the old files back exactly.
  const c = copyOfLive();
  assert.throws(() => restore(out.dest, c, { allowOlder: true, hooks: { beforeActivate: () => {
    const marker = JSON.parse(fs.readFileSync(path.join(c, MARKER)));
    fs.rmSync(path.join(c, marker.staging), { recursive: true });
    boom();
  } } }), /injected/);
  assert.deepEqual(recover(c), { recovered: true, rolledBack: true });
  assert.deepEqual(reopen(c), oldSnapshot);

  // 4. The state file cannot be installed (I/O error during the switch): recovery finishes it later.
  const d = copyOfLive();
  const rename = fs.renameSync;
  const fail = t.mock.method(fs, 'renameSync', (from, to) => {
    if (String(from).endsWith(`${MARKER}.install`) && String(to).endsWith(path.basename(relay.store.stateFile))) throw new Error('EIO');
    return rename(from, to);
  });
  assert.throws(() => restore(out.dest, d, { allowOlder: true }), /EIO/);
  fail.mock.restore();
  assert.ok(fs.existsSync(path.join(d, MARKER)));
  recover(d); // the staged state file is still there, so recovery completes the switch
  assert.deepEqual(reopen(d).drill, newDrill);
});

test('a failed restore rolls back without leaving files that only existed in the backup', (t) => {
  const os = require('os');
  const path = require('path');
  const { backup } = require('../scripts/backup');
  const { restore, recover, MARKER } = require('../scripts/restore');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rollback-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const source = path.join(root, 'source');
  const target = path.join(root, 'target');
  const stateName = 'incidents-venue.json';
  const receiptName = 'receipts-venue.json';
  fs.mkdirSync(source);
  fs.mkdirSync(target);
  const original = JSON.stringify({ revision: 2 });
  fs.writeFileSync(path.join(target, stateName), original);
  fs.writeFileSync(path.join(source, stateName), JSON.stringify({ revision: 1 }));
  fs.writeFileSync(path.join(source, receiptName), '{}');
  const out = backup(source, path.join(root, 'backups'));

  assert.throws(() => restore(out.dest, target, { allowOlder: true, hooks: {
    beforeActivate: () => {
      const marker = JSON.parse(fs.readFileSync(path.join(target, MARKER)));
      fs.rmSync(path.join(target, marker.staging, stateName));
      throw new Error('injected interruption with a damaged candidate');
    },
  } }), /injected interruption/);
  assert.deepEqual(recover(target), { recovered: true, rolledBack: true });
  assert.equal(fs.readFileSync(path.join(target, stateName), 'utf8'), original);
  assert.equal(fs.existsSync(path.join(target, receiptName)), false);
  assert.deepEqual(recover(target), { recovered: false });
});

test('recovery refuses a marker written by the old restore format and changes nothing', (t) => {
  const os = require('os');
  const path = require('path');
  const { recover, MARKER } = require('../scripts/restore');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'legacy-marker-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const marker = JSON.stringify({ stamp: 'x', staging: '.restore-x', kept: 'pre-restore-x', stateName: 'incidents-v.json', files: {} });
  fs.writeFileSync(path.join(dir, MARKER), marker);
  fs.writeFileSync(path.join(dir, 'incidents-v.json'), '{"revision":3}');
  assert.throws(() => recover(dir), /legacy restore marker/);
  assert.equal(fs.readFileSync(path.join(dir, MARKER), 'utf8'), marker, 'the marker stays, so the relay stays blocked');
  assert.equal(fs.readFileSync(path.join(dir, 'incidents-v.json'), 'utf8'), '{"revision":3}');
});

test('SIGTERM stops the relay promptly and releases the data lock while a proxy holds idle keep-alive sockets', async (t) => {
  const os = require('os');
  const path = require('path');
  const http = require('http');
  const { spawn } = require('child_process');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sigterm-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const port = 20000 + Math.floor(Math.random() * 20000);
  const relay = spawn(process.execPath, ['server.js'], {
    cwd: path.join(__dirname, '..'),
    env: { ...process.env, DATA_DIR: dir, PORT: String(port), LIVE_ALERTS: 'disabled', OPERATOR_PASSWORD: 'x', CROWDSHIELD_SECRET: 'y' },
    stdio: 'ignore',
  });
  t.after(() => relay.kill('SIGKILL'));
  const agent = new http.Agent({ keepAlive: true });
  const get = () => new Promise((resolve, reject) => http.get({ port, path: '/relay/health', agent }, (res) => { res.resume(); res.on('end', () => resolve(res.statusCode)); }).on('error', reject));
  for (let i = 0; ; i += 1) {
    try { if ((await get()) === 200) break; } catch (err) { if (i > 100) throw err; }
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.ok(fs.existsSync(path.join(dir, 'relay.lock')));
  const started = Date.now();
  const exited = new Promise((resolve) => relay.on('exit', resolve));
  relay.kill('SIGTERM');
  assert.equal(await exited, 0);
  assert.ok(Date.now() - started < 2500, `took ${Date.now() - started} ms`);
  assert.ok(!fs.existsSync(path.join(dir, 'relay.lock')), 'the lock is released, so a restore can start at once');
  agent.destroy();
});

test('a relay will not start on a folder with an interrupted restore', async () => {
  const os = require('os');
  const path = require('path');
  const { spawnSync } = require('child_process');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'marker-'));
  fs.writeFileSync(path.join(dir, 'restore-in-progress.json'), '{}');
  const run = spawnSync(process.execPath, ['server.js'], {
    cwd: path.join(__dirname, '..'),
    env: { ...process.env, DATA_DIR: dir, PORT: '0', LIVE_ALERTS: 'disabled', OPERATOR_PASSWORD: 'x', CROWDSHIELD_SECRET: 'y' },
    encoding: 'utf8',
    timeout: 10000,
  });
  assert.equal(run.status, 1);
  assert.match(run.stderr, /--recover/);
  assert.ok(!fs.existsSync(path.join(dir, 'relay.lock')), 'the refused relay released its lock');
});

test('eight processes racing for one stale lock: exactly one wins', async () => {
  const os = require('os');
  const path = require('path');
  const { spawn } = require('child_process');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'race-'));
  for (let round = 0; round < 5; round += 1) {
    const old = new Date(Date.now() - 60000);
    fs.writeFileSync(path.join(dir, 'relay.lock'), JSON.stringify({ pid: 1, host: 'gone-host' }));
    fs.utimesSync(path.join(dir, 'relay.lock'), old, old);
    const go = Date.now() + 700; // every child spins until the same instant, so they really race
    const child = `const { holdDataLock } = require(${JSON.stringify(path.join(__dirname, '..', 'lib', 'dataLock'))});
      while (Date.now() < ${go}) {}
      try { holdDataLock(${JSON.stringify(dir)}); console.log('won'); setTimeout(() => process.exit(0), 600); }
      catch (e) { console.log('lost'); }`;
    const results = await Promise.all(Array.from({ length: 8 }, () => new Promise((resolve) => {
      const p = spawn(process.execPath, ['-e', child]);
      let out = '';
      p.stdout.on('data', (d) => { out += d; });
      p.on('exit', () => resolve(out.trim()));
    })));
    assert.equal(results.filter((r) => r === 'won').length, 1, `round ${round}: ${results}`);
  }
});

test('a rollback restore never undoes a sign-out or a screen revoke made after the backup', async (t) => {
  const os = require('os');
  const path = require('path');
  const { backup } = require('../scripts/backup');
  const { restore } = require('../scripts/restore');
  const relay = await startRelay({ managedDisplays: [{ id: 'lobby-1', audience: 'drill' }] });
  t.after(relay.close);
  await relay.enrollDisplay('lobby-1');
  const op = await relay.operator();
  await emitAck(op, 'incident:raise', { hazard: 'FIRE', mode: 'drill' });
  const venueId = relay.store.venueId;
  fs.writeFileSync(path.join(relay.dir, `revoked-sessions-${venueId}.json`), JSON.stringify({ before: Date.now() + 1e6 }));
  const out = backup(relay.dir, fs.mkdtempSync(path.join(os.tmpdir(), 'backup-')));

  fs.writeFileSync(path.join(relay.dir, `revoked-sessions-${venueId}.json`), JSON.stringify({ before: Date.now() + 1e6, after: Date.now() + 1e6 }));
  relay.registry.revoke('lobby-1');
  await emitAck(op, 'incident:clear', { incidentId: relay.store.current('drill').id });
  const live = fs.mkdtempSync(path.join(os.tmpdir(), 'live-'));
  fs.cpSync(relay.dir, live, { recursive: true });

  restore(out.dest, live, { allowOlder: true });
  const revoked = JSON.parse(fs.readFileSync(path.join(live, `revoked-sessions-${venueId}.json`)));
  assert.deepEqual(Object.keys(revoked).sort(), ['after', 'before']);
  const displays = JSON.parse(fs.readFileSync(path.join(live, `displays-${venueId}.json`)));
  assert.equal(displays['lobby-1'], undefined, 'the revoked screen session stays revoked');
  assert.equal(JSON.parse(fs.readFileSync(path.join(live, path.basename(relay.store.stateFile)))).revision, out.manifest.revision);
});

test('a sign-out written during a backup is fenced like an incident commit', async (t) => {
  const os = require('os');
  const path = require('path');
  const { backup } = require('../scripts/backup');
  const relay = await startRelay();
  t.after(relay.close);
  const op = await relay.operator();
  await emitAck(op, 'incident:raise', { hazard: 'FIRE', mode: 'drill' });
  const revokedFile = path.join(relay.dir, `revoked-sessions-${relay.store.venueId}.json`);
  fs.writeFileSync(revokedFile, JSON.stringify({ a: 1 }));
  let wrote = false;
  const readFile = (file) => {
    const bytes = fs.readFileSync(file);
    if (!wrote && file === revokedFile) {
      wrote = true;
      fs.writeFileSync(revokedFile, JSON.stringify({ a: 1, b: 2 })); // lands after the first pass read it
    }
    return bytes;
  };
  const out = backup(relay.dir, fs.mkdtempSync(path.join(os.tmpdir(), 'backup-')), { readFile });
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(out.dest, path.basename(revokedFile)))), { a: 1, b: 2 });
});

test('a saved live incident can only be moved on or ended by a named operator, even after a config change', async (t) => {
  const { createAuth } = require('../lib/auth');
  const first = await startRelay();
  const op = await first.operator();
  const live = (await emitAck(op, 'incident:raise', { hazard: 'EARTHQUAKE', mode: 'live' })).incident;
  assert.equal(live.state, 'active');
  await first.close();

  // Recovery config: no named accounts, so the shared password works again.
  const sharedAuth = createAuth({ secret: 'test-secret', operatorPassword: 'pw', telemetryKey: 'tk' });
  const second = await startRelay({ dir: first.dir, authOverride: sharedAuth });
  t.after(second.close);
  const shared = await second.client({ token: sharedAuth.login('pw', 'Anyone', second.store.venueId) });
  assert.equal((await emitAck(shared, 'incident:phase', { incidentId: live.id, phase: 'evacuate' })).error, 'named_account_required');
  assert.equal((await emitAck(shared, 'incident:clear', { incidentId: live.id })).error, 'named_account_required');
  assert.equal(second.store.current('live').state, 'active');
  assert.equal(second.store.current('live').phase, 'shelter');
  // Drills stay open to the shared password.
  assert.equal((await emitAck(shared, 'incident:raise', { hazard: 'FIRE', mode: 'drill' })).ok, true);
});

test('screen enroll and revoke are in the durable audit log with who did it', async (t) => {
  const relay = await startRelay({ managedDisplays: [{ id: 'lobby-1', audience: 'live' }] });
  t.after(relay.close);
  await relay.enrollDisplay('lobby-1');
  const token = auth.login('pw', 'Tester', relay.store.venueId);
  const res = await fetch(`${relay.url}/relay/displays/lobby-1/revoke`, { method: 'POST', headers: { authorization: `Bearer ${token}` } });
  assert.equal(res.status, 200);
  const entries = relay.store.recentAudit().filter((e) => e.action.startsWith('display_'));
  assert.deepEqual(entries.map((e) => [e.action, e.deviceId, e.actor]), [
    ['display_enrollment_code', 'lobby-1', 'Tester'],
    ['display_enrolled', 'lobby-1', 'Tester'],
    ['display_revoked', 'lobby-1', 'Tester'],
  ]);
});

test('each evacuate phase sends people to its approved assembly point by id, with a step-free alternative', async (t) => {
  const os = require('os');
  const path = require('path');
  const { loadVenue, buildPhaseMessages, liveReadiness } = require('../lib/venue');
  const raw = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'config', 'venue.json'), 'utf8'));
  raw.assemblyPoints = [
    { id: 'stairs', name: 'Upper terrace', latitude: -37.72, longitude: 145.04, accessible: false },
    { id: 'lawn', name: 'North Lawn', latitude: -37.72, longitude: 145.05, accessible: true, note: 'East ramp' },
  ];
  raw.messages.FIRE.assemblyPointId = 'stairs';
  raw.messages.EARTHQUAKE.evacuate.assemblyPointId = 'lawn';
  raw.messages.OVERCROWDING.assemblyPointId = null; // "follow staff", no destination
  raw.messages.GENERAL.assemblyPointId = 'lawn';
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'venue-')), 'venue.json');
  fs.writeFileSync(file, JSON.stringify(raw));
  const v = loadVenue(file);

  const fire = buildPhaseMessages(v, 'FIRE').evacuate;
  assert.deepEqual([fire.assemblyPoint.id, fire.accessibleAlternative.id], ['stairs', 'lawn'], 'not simply the first listed point');
  assert.equal('assemblyPointId' in fire, false);
  const quake = buildPhaseMessages(v, 'EARTHQUAKE');
  assert.deepEqual([quake.shelter.assemblyPoint, quake.evacuate.assemblyPoint.id, quake.evacuate.accessibleAlternative], [null, 'lawn', null]);
  assert.equal(buildPhaseMessages(v, 'OVERCROWDING').evacuate.assemblyPoint, null);
  assert.equal(quake.allClear.assemblyPoint, null);

  // Live needs every evacuate route named; an unknown id stops the venue loading at all.
  delete raw.messages.GENERAL.assemblyPointId;
  fs.writeFileSync(file, JSON.stringify(raw));
  assert.match(liveReadiness({ ...loadVenue(file), isExample: false }).join(' | '), /messages.GENERAL needs assemblyPointId/);
  raw.messages.GENERAL.assemblyPointId = 'car-park';
  fs.writeFileSync(file, JSON.stringify(raw));
  assert.throws(() => loadVenue(file), /car-park is not an assembly point id/);

  // The route is frozen at raise: a late joiner and a restarted relay send people to the same place.
  const relay = await startRelay({ venueOverride: { ...v, isExample: false } });
  t.after(relay.close);
  const op = await relay.operator();
  const raised = (await emitAck(op, 'incident:raise', { hazard: 'FIRE', mode: 'drill' })).incident;
  const late = await relay.client({ clientType: 'attendee', audience: 'drill' });
  const seen = await waitFor(() => received(late, 'incident-snapshot')[0]?.find((i) => i.id === raised.id));
  assert.deepEqual([seen.message.assemblyPoint.id, seen.message.accessibleAlternative.id], ['stairs', 'lawn']);
});
