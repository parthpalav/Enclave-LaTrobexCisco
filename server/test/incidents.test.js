const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');

const { startRelay, emitAck, waitFor, received, auth } = require('./helpers');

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
  await assert.rejects(relay.client({ token: auth.login('pw', 'x', 'other-venue') }), /wrong_venue/);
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
  phone.emit('incident:receipt', { incidentId: incident.id, stage: 'received' });
  phone.emit('incident:receipt', { incidentId: incident.id, stage: 'rendered' });
  phone.emit('incident:receipt', { incidentId: incident.id, stage: 'rendered' });
  const summary = await waitFor(() => received(op, 'incident-receipts').find((r) => r.rendered === 1));
  assert.equal(summary.received, 1);
  assert.deepEqual(summary.byType.attendee, { received: 1, rendered: 1 });
});

test('login issues an operator token and locks out repeated failures', async (t) => {
  const relay = await startRelay();
  t.after(relay.close);
  const post = (body) =>
    fetch(`${relay.url}/relay/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

  const ok = await post({ password: 'pw', name: 'Sam' });
  assert.equal(ok.status, 200);
  const { token } = await ok.json();
  const session = await fetch(`${relay.url}/relay/auth/session`, { headers: { Authorization: `Bearer ${token}` } });
  assert.deepEqual((await session.json()).name, 'Sam');

  for (let i = 0; i < 5; i += 1) assert.equal((await post({ password: 'nope' })).status, 401);
  assert.equal((await post({ password: 'pw' })).status, 429);
  assert.equal((await fetch(`${relay.url}/relay/incidents`)).status, 401);
});
