const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { startRelay, emitAck, waitFor, received, auth, venue } = require('./helpers');

const screens = [{ id: 'lobby-1', audience: 'drill' }, { id: 'gate-2', audience: 'drill' }];

async function api(relay, route, { token, method = 'GET', body } = {}) {
  const res = await fetch(`${relay.url}/relay${route}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, headers: res.headers, body: await res.json().catch(() => null) };
}

const staff = (action, revision, extra = {}) => ({ action, revision, requestId: require('crypto').randomUUID(), issuedAt: Date.now(), ...extra });

/** A drill that went shelter -> evacuate -> clear, drawn by lobby-1 only, then replaced by a new drill. */
async function replacedDrill(relay) {
  const op = await relay.operator();
  const lobby = await relay.client(await relay.enrollDisplay('lobby-1'));
  await relay.enrollDisplay('gate-2'); // enrolled, but switched off for the whole drill
  const draw = async (incident) => {
    for (const stage of ['received', 'rendered']) lobby.emit('incident:receipt', { incidentId: incident.id, revision: incident.revision, stage });
    await waitFor(() => received(op, 'incident-receipts').some((r) => r.incidentId === incident.id && r.revision === incident.revision && r.managed?.rendered === 1));
  };
  const raised = (await emitAck(op, 'incident:raise', { hazard: 'EARTHQUAKE', mode: 'drill' })).incident;
  await draw(raised);
  const evacuate = (await emitAck(op, 'incident:phase', { incidentId: raised.id, phase: 'evacuate' })).incident;
  await draw(evacuate);
  const cleared = (await emitAck(op, 'incident:clear', { incidentId: raised.id })).incident;
  const next = (await emitAck(op, 'incident:raise', { hazard: 'FIRE', mode: 'drill' })).incident;
  assert.equal(relay.store.current('drill').id, next.id, 'the first drill has left the current set');
  return { first: cleared, next };
}

test('a replaced drill can be reconstructed, acknowledged and exported, after a restart and a restore', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'history-'));
  let relay = await startRelay({ dir, managedDisplays: screens });
  t.after(() => relay.close());
  const token = auth.login('pw', 'Tester', venue.id);
  const { first, next } = await replacedDrill(relay);

  // Anonymous clients can not read history, export it, or record staff actions.
  assert.equal((await api(relay, '/incidents/history')).status, 401);
  assert.equal((await api(relay, `/incidents/${first.id}/timeline`)).status, 401);
  assert.equal((await api(relay, `/incidents/${first.id}/export`)).status, 401);
  assert.equal((await api(relay, `/incidents/${first.id}/staff-actions`, { method: 'POST', body: staff('acknowledge', first.revision) })).status, 401);

  const list = (await api(relay, '/incidents/history', { token })).body.incidents;
  assert.deepEqual(list.map((i) => i.id), [next.id, first.id]);
  assert.equal(list[1].state, 'cleared');
  assert.equal(list[1].venueRevision, venue.revision);

  // Staff actions name the exact revision. A stale one is refused, a retry answers as before, a reused id is refused.
  const ack = staff('acknowledge', first.revision, { note: 'Wardens confirmed the lawn is clear' });
  assert.equal((await api(relay, `/incidents/${first.id}/staff-actions`, { token, method: 'POST', body: ack })).status, 201);
  assert.equal((await api(relay, `/incidents/${first.id}/staff-actions`, { token, method: 'POST', body: ack })).body.replayed, true);
  assert.equal((await api(relay, `/incidents/${first.id}/staff-actions`, { token, method: 'POST', body: { ...ack, action: 'escalate' } })).body.error, 'request_id_reused');
  const stale = await api(relay, `/incidents/${first.id}/staff-actions`, { token, method: 'POST', body: staff('escalate', first.revision - 1) });
  assert.equal(stale.status, 409);
  assert.equal(stale.body.error, 'revision_changed');
  // An action on the new drill can not be attached to the old one, or the other way round.
  assert.equal((await api(relay, `/incidents/${next.id}/staff-actions`, { token, method: 'POST', body: staff('escalate', first.revision) })).body.error, 'revision_changed');
  assert.equal((await api(relay, `/incidents/${first.id}/staff-actions`, { token, method: 'POST', body: staff('escalate', first.revision) })).status, 201);

  const check = async (where) => {
    const tl = (await api(relay, `/incidents/${first.id}/timeline`, { token })).body;
    assert.deepEqual(tl.events.filter((e) => e.revision != null).map((e) => e.action), ['raise', 'phase', 'clear'], where);
    assert.equal(tl.events[0].actor, 'Tester');
    assert.deepEqual(tl.staffActions.map((a) => [a.action, a.incidentRevision, a.actor]), [['acknowledge', first.revision, 'Tester'], ['escalate', first.revision, 'Tester']], where);
    const [lobby, gate] = tl.delivery.screens;
    // The screen that drew both phases stays distinct from the configured screen that missed everything.
    assert.equal(lobby.id, 'lobby-1');
    assert.equal(lobby.everRendered, true, where);
    assert.equal(lobby.lastRenderedRevision, first.revision - 1, where);
    assert.deepEqual({ id: gate.id, everRendered: gate.everRendered, online: gate.online }, { id: 'gate-2', everRendered: false, online: false }, where);
    return tl;
  };
  await check('before restart');

  const exported = await api(relay, `/incidents/${first.id}/export`, { token });
  assert.equal(exported.status, 200);
  assert.match(exported.headers.get('content-disposition'), /attachment; filename="incident-/);
  assert.equal(exported.body.exportedBy, 'Tester');
  assert.doesNotMatch(JSON.stringify(exported.body), /sessionHash|deviceSession|password|token/i, 'no credentials in an export');

  // Restart on the same folder.
  await relay.close();
  relay = await startRelay({ dir, managedDisplays: screens });
  await check('after restart');

  // Restore a checkpoint into a clean folder and start there.
  const { backup } = require('../scripts/backup');
  const { restore } = require('../scripts/restore');
  const saved = backup(dir, fs.mkdtempSync(path.join(os.tmpdir(), 'history-backup-')));
  const clean = fs.mkdtempSync(path.join(os.tmpdir(), 'history-restored-'));
  await relay.close();
  restore(saved.dest, clean);
  relay = await startRelay({ dir: clean, managedDisplays: screens });
  await check('after restore');
});

test('history says when a session expired, there is nothing yet, or older evidence is gone', async (t) => {
  const relay = await startRelay({ managedDisplays: screens });
  t.after(relay.close);
  const token = auth.login('pw', 'Tester', venue.id);
  assert.deepEqual((await api(relay, '/incidents/history', { token })).body.incidents, []);
  assert.equal((await api(relay, '/incidents/nope/timeline', { token })).status, 404);
  assert.equal((await api(relay, '/incidents/history', { token: 'expired.or.forged' })).status, 401);

  // An incident older than the archive is still listed from the audit log, marked as such.
  const op = await relay.operator();
  const first = (await emitAck(op, 'incident:raise', { hazard: 'FIRE', mode: 'drill' })).incident;
  await emitAck(op, 'incident:clear', { incidentId: first.id });
  relay.store.state.archive = []; // as if 50 newer incidents had pushed it out
  await emitAck(op, 'incident:raise', { hazard: 'GENERAL', mode: 'drill' });
  relay.store.state.archive = relay.store.state.archive.filter((i) => i.id !== first.id);
  const old = (await api(relay, '/incidents/history', { token })).body.incidents.find((i) => i.id === first.id);
  assert.equal(old.evidence, 'audit_only');
  assert.equal(old.state, 'cleared');
  const tl = (await api(relay, `/incidents/${first.id}/timeline`, { token })).body;
  assert.equal(tl.evidence, 'audit_only');
  assert.equal(tl.delivery, null);

  // A storage failure is reported, not shown as an empty history.
  const { mock } = require('node:test');
  const broken = mock.method(relay.store, 'history', () => { throw new Error('EIO'); });
  assert.equal((await api(relay, '/incidents/history', { token })).status, 500);
  broken.mock.restore();
});

test('the shared drill password can not record staff actions on a live incident', async (t) => {
  // A live incident raised by a named operator, then the relay restarted with only the shared drill password.
  const first = await startRelay();
  const live = (await emitAck(await first.operator(), 'incident:raise', { hazard: 'FIRE', mode: 'live' })).incident;
  await first.close();
  const sharedOnly = require('../lib/auth').createAuth({ secret: 'test-secret', operatorPassword: 'pw' });
  const relay = await startRelay({ dir: first.dir, authOverride: sharedOnly });
  t.after(relay.close);
  const shared = sharedOnly.login('pw', 'Someone', venue.id);
  const res = await api(relay, `/incidents/${live.id}/staff-actions`, { token: shared, method: 'POST', body: staff('acknowledge', live.revision) });
  assert.equal(res.status, 403);
  assert.equal(res.body.error, 'named_account_required');
});

test('drill results say per step how fast screens, phones and push reached people, and who missed it', async (t) => {
  const pushSend = async () => ({ statusCode: 201 });
  const relay = await startRelay({ managedDisplays: screens, pushSend });
  t.after(relay.close);
  const token = auth.login('pw', 'Tester', venue.id);
  relay.push.subscribe({ endpoint: 'https://fcm.googleapis.com/fcm/send/a', keys: { p256dh: 'x'.repeat(20), auth: 'y'.repeat(20) }, audience: 'drill' });
  const op = await relay.operator();
  const lobby = await relay.client(await relay.enrollDisplay('lobby-1'));
  await relay.enrollDisplay('gate-2'); // enrolled but switched off
  const phone = await relay.client({ clientType: 'attendee', audience: 'drill', deviceId: 'phone-1' });

  const raised = (await emitAck(op, 'incident:raise', { hazard: 'OVERCROWDING', mode: 'drill' })).incident;
  for (const s of [lobby, phone]) for (const stage of ['received', 'rendered', 'visible']) s.emit('incident:receipt', { incidentId: raised.id, revision: raised.revision, stage });
  await waitFor(() => received(op, 'incident-receipts').some((r) => r.revision === raised.revision && r.rendered === 1 && r.managed?.rendered === 1));
  await waitFor(() => received(op, 'push-result').some((r) => r.revision === raised.revision));
  const cleared = (await emitAck(op, 'incident:clear', { incidentId: raised.id })).incident;

  const { results } = (await api(relay, `/incidents/${raised.id}/timeline`, { token })).body;
  assert.deepEqual(results.map((r) => [r.step, r.revision]), [['raise', raised.revision], ['clear', cleared.revision]]);
  const [raise, clear] = results;
  assert.equal(raise.actor, 'Tester');
  assert.deepEqual({ ...raise.screens, firstMs: typeof raise.screens.firstMs }, { expected: 2, showed: 1, missing: ['gate-2'], firstMs: 'number', allMs: null });
  assert.ok(raise.screens.firstMs < 2000);
  assert.deepEqual({ received: raise.browsers.received, showed: raise.browsers.showed, inView: raise.browsers.inView }, { received: 1, showed: 1, inView: 1 });
  assert.ok(raise.browsers.medianMs <= raise.browsers.slowestMs);
  assert.deepEqual(raise.push, { sent: 1, accepted: 1, expired: 0, failed: 0 });
  // Nobody drew the all-clear: both enrolled screens are missing it, and no browser showed it.
  assert.deepEqual(clear.screens.missing, ['lobby-1', 'gate-2']);
  assert.equal(clear.browsers.showed, 0);

  // The export carries the same results.
  const exported = (await api(relay, `/incidents/${raised.id}/export`, { token })).body;
  assert.deepEqual(exported.results.map((r) => r.step), ['raise', 'clear']);
});
