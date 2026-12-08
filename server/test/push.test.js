const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const webpush = require('web-push');

const { startRelay, emitAck, waitFor, received } = require('./helpers');
const { validSubscription } = require('../lib/push');

/** A subscription shaped like the one Chrome or Safari hands back, with real keys so encryption can run. */
function phone(host = 'fcm.googleapis.com') {
  const ecdh = crypto.createECDH('prime256v1');
  ecdh.generateKeys();
  return {
    endpoint: `https://${host}/fcm/send/${crypto.randomBytes(12).toString('hex')}`,
    keys: { p256dh: ecdh.getPublicKey().toString('base64url'), auth: crypto.randomBytes(16).toString('base64url') },
  };
}

const post = (relay, route, body) =>
  fetch(`${relay.url}/relay${route}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

test('only subscriptions from the browsers\' push services are accepted', () => {
  const ok = phone();
  assert.ok(validSubscription({ subscription: ok, audience: 'drill' }));
  assert.ok(validSubscription({ subscription: phone('web.push.apple.com'), audience: 'live' }));
  assert.ok(validSubscription({ subscription: phone('updates.push.services.mozilla.com'), audience: 'live' }));
  // The relay would POST to these at alert time: internal hosts, plain HTTP and odd ports are refused.
  for (const endpoint of ['http://fcm.googleapis.com/x', 'https://169.254.169.254/latest', 'https://relay:5001/relay/x', 'https://fcm.googleapis.com:8443/x', 'https://evilfcm.googleapis.com.example/x', 'not a url']) {
    assert.equal(validSubscription({ subscription: { ...ok, endpoint }, audience: 'drill' }), null, endpoint);
  }
  assert.equal(validSubscription({ subscription: ok, audience: 'everyone' }), null);
  assert.equal(validSubscription({ subscription: { ...ok, keys: { p256dh: 'x', auth: ok.keys.auth } }, audience: 'drill' }), null);
});

test('a drill reaches opted-in drill phones with the page closed, and live phones never see it', async (t) => {
  const calls = [];
  let answer = () => ({ statusCode: 201 });
  const pushSend = async (sub, payload, options) => {
    webpush.generateRequestDetails(sub, payload, options); // throws on a bad topic, TTL, urgency or key
    calls.push({ endpoint: sub.endpoint, payload: JSON.parse(payload), options });
    const r = answer(sub);
    if (r.statusCode >= 400) throw Object.assign(new Error('push service refused'), r);
    return r;
  };
  let relay = await startRelay({ pushSend });
  t.after(() => relay.close());

  const key = await (await fetch(`${relay.url}/relay/push/key`)).json();
  assert.equal(key.publicKey, relay.push.publicKey);
  const drillPhone = phone();
  const stalePhone = phone();
  const livePhone = phone();
  for (const [sub, audience] of [[drillPhone, 'drill'], [stalePhone, 'drill'], [livePhone, 'live']]) {
    assert.equal((await post(relay, '/push/subscriptions', { subscription: sub, audience })).status, 201);
  }
  assert.equal((await post(relay, '/push/subscriptions', { subscription: { ...drillPhone, endpoint: 'https://10.0.0.5/x' }, audience: 'drill' })).status, 400);
  assert.deepEqual((await (await fetch(`${relay.url}/relay/health`)).json()).push, { configured: true, subscribers: { live: 1, drill: 2 } });

  // The stale phone's subscription has expired at the push service.
  answer = (sub) => ({ statusCode: sub.endpoint === stalePhone.endpoint ? 410 : 201 });
  const op = await relay.operator();
  const raised = (await emitAck(op, 'incident:raise', { hazard: 'FIRE', mode: 'drill' })).incident;
  const result = await waitFor(() => received(op, 'push-result').find((r) => r.revision === raised.revision));
  assert.deepEqual({ sent: result.sent, accepted: result.accepted, gone: result.gone, failed: result.failed }, { sent: 2, accepted: 1, gone: 1, failed: 0 });
  assert.ok(calls.every((c) => c.endpoint !== livePhone.endpoint), 'a drill never goes to a live phone');
  const shown = calls.find((c) => c.endpoint === drillPhone.endpoint).payload;
  assert.equal(shown.title, 'DRILL: Fire evacuation');
  assert.match(shown.body, /Leave the building/);
  assert.equal(shown.url, '/display?audience=drill');
  assert.equal(calls[0].options.urgency, 'high');
  assert.equal(calls[0].options.topic.length, 32);

  // Later revisions replace the earlier notification and say where to go, then that it is over.
  calls.length = 0;
  answer = () => ({ statusCode: 201 });
  await emitAck(op, 'incident:clear', { incidentId: raised.id });
  await waitFor(() => calls.length === 1);
  assert.equal(calls[0].endpoint, drillPhone.endpoint, 'the expired phone was dropped');
  assert.equal(calls[0].payload.cleared, true);
  assert.equal(calls[0].payload.title, 'DRILL: All clear');

  // Subscriptions survive a restart; unsubscribe takes the phone off.
  await relay.close();
  relay = await startRelay({ dir: relay.dir, pushSend });
  assert.deepEqual(relay.push.counts(), { live: 1, drill: 1 });
  assert.equal((await post(relay, '/push/unsubscribe', { endpoint: drillPhone.endpoint })).status, 200);
  assert.deepEqual(relay.push.counts(), { live: 1, drill: 0 });
});

test('with no VAPID keys web push is off and says so', async (t) => {
  const relay = await startRelay();
  t.after(relay.close);
  assert.equal((await fetch(`${relay.url}/relay/push/key`)).status, 404);
  assert.equal((await post(relay, '/push/subscriptions', { subscription: phone(), audience: 'drill' })).status, 404);
  assert.deepEqual((await (await fetch(`${relay.url}/relay/health`)).json()).push, { configured: false });
});
