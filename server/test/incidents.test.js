const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');

const { startRelay, emitAck, waitFor, received, auth } = require('./helpers');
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
  assert.equal(b.changed, false);
  assert.equal(c.changed, false);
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
  assert.equal(retry.changed, false);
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
  const mock = t.mock.method(fs, 'appendFileSync', () => {
    throw new Error('audit disk full');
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
  const retry = await emitAck(op2, 'incident:raise', { hazard: 'FIRE', mode: 'live', requestId: 'x' });
  assert.equal(retry.changed, false);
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
  assert.deepEqual(summary.byType.attendee, { received: 1, rendered: 1 });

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
  assert.equal(retry.changed, false);
  assert.equal(retry.superseded, true);
  assert.equal(second.store.current('drill').state, 'cleared');
  assert.equal(second.store.current('drill').id, raised.id);
});

test('request ids older than the retention window are refused, never treated as new', () => {
  const dir = fs.mkdtempSync(require('path').join(require('os').tmpdir(), 'relay-'));
  let clock = Date.parse('2026-12-07T00:00:00Z');
  const store = new IncidentStore({ dir, venueId: 'v', now: () => new Date(clock) });
  const msg = { title: 't' };
  const a = store.raise({ hazard: 'FIRE', mode: 'drill', actor: 'A', message: msg, requestId: 'a', issuedAt: clock });
  store.clear({ incidentId: a.incident.id, actor: 'A', requestId: 'c', issuedAt: clock });

  clock += 25 * 60 * 60 * 1000;
  // A command issued a day ago whose id has aged out must not act now.
  assert.throws(() => store.raise({ hazard: 'FIRE', mode: 'drill', actor: 'A', message: msg, requestId: 'old', issuedAt: clock - 25 * 3600e3 }), /request_expired/);
  // Pruning the first ids on the next commit sets a floor; anything issued before it is refused.
  store.raise({ hazard: 'GENERAL', mode: 'drill', actor: 'A', message: msg, requestId: 'b', issuedAt: clock });
  assert.equal(store.state.requests.a, undefined);
  assert.throws(() => store.raise({ hazard: 'FIRE', mode: 'drill', actor: 'A', message: msg, requestId: 'a', issuedAt: clock - 25 * 3600e3 }), /request_expired/);
  assert.throws(() => store.raise({ hazard: 'FIRE', mode: 'drill', actor: 'A', message: msg, requestId: 'x' }), /invalid_request/);
  // The same id from a different operator is a different command.
  assert.throws(() => store.raise({ hazard: 'GENERAL', mode: 'drill', actor: 'B', message: msg, requestId: 'b', issuedAt: clock }), /request_id_reused/);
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

test('enrolled billboards must prove their key and form the expected delivery count', async (t) => {
  const relay = await startRelay({ managedDisplays: [{ id: 'lobby-1', key: 'k1' }, { id: 'gate-2', key: 'k2' }] });
  t.after(relay.close);
  await assert.rejects(relay.client({ clientType: 'billboard', deviceId: 'lobby-1', deviceKey: 'wrong' }), /unauthorized/);
  const lobby = await relay.client({ clientType: 'billboard', deviceId: 'lobby-1', deviceKey: 'k1' });
  const op = await relay.operator();

  const { incident } = await emitAck(op, 'incident:raise', { hazard: 'FIRE', mode: 'live', requestId: 'm' });
  await waitFor(() => received(lobby, 'incident').length);
  lobby.emit('incident:receipt', { incidentId: incident.id, revision: incident.revision, stage: 'rendered' });
  const summary = await waitFor(() => received(op, 'incident-receipts').find((r) => r.managed?.rendered === 1));
  assert.deepEqual(summary.managed, { expected: 2, rendered: 1, missing: ['gate-2'] });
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
  const append = t.mock.method(fs, 'appendFileSync', () => {
    throw new Error('audit disk full');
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
