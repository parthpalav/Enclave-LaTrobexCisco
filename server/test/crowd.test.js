const { test } = require('node:test');
const assert = require('node:assert/strict');

const { createCrowdState } = require('../lib/crowdState');
const { startCameraPoll } = require('../services/crowdFeeds');
const { startRelay, waitFor, received, venue } = require('./helpers');

const silent = { info() {}, warn() {}, success() {}, alert() {} };

test('crowd state reports unavailable, live and stale honestly', () => {
  let clock = 1_000_000;
  const crowd = createCrowdState({ venue, now: () => clock });
  assert.equal(crowd.current().freshness, 'unavailable');
  assert.equal(crowd.current().count, null);

  crowd.update({ count: Math.ceil(venue.capacity * 0.9), capturedAt: clock, source: { kind: 'camera', cameraId: 'cam-1' } });
  assert.equal(crowd.current().status, 'DANGER');
  assert.equal(crowd.current().freshness, 'live');

  clock += (venue.telemetry.staleAfterSeconds + 1) * 1000;
  const stale = crowd.current();
  assert.equal(stale.freshness, 'stale');
  assert.equal(stale.status, 'UNKNOWN', 'a stale reading never claims a status');

  assert.equal(crowd.update({ count: 1, capturedAt: 5, source: null }), false, 'older samples are ignored');
  assert.throws(() => crowd.update({ count: -1 }));
});

test('camera poll keeps a real zero distinct from an outage', async () => {
  const crowd = createCrowdState({ venue });
  let reply = { ok: true, json: async () => ({ people_count: 0, timestamp: Date.now() / 1000 }) };
  const stop = startCameraPoll({ baseUrl: 'http://cv', cameraId: 'cam-1', crowd, logger: silent, intervalMs: 20, fetchImpl: async () => reply });
  await waitFor(() => crowd.current().freshness === 'live');
  assert.equal(crowd.current().count, 0);
  assert.equal(crowd.current().source.kind, 'camera');

  reply = { ok: false, status: 503 };
  await new Promise((r) => setTimeout(r, 60));
  stop();
  assert.equal(crowd.current().count, 0, 'outage does not overwrite the last real reading');
});

test('telemetry endpoint needs the key and reaches displays', async (t) => {
  const relay = await startRelay({ crowd: createCrowdState({ venue }) });
  t.after(relay.close);
  const display = await relay.client({ clientType: 'attendee' });
  const post = (headers) =>
    fetch(`${relay.url}/relay/telemetry`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify({ count: 12, cameraId: 'cam-1', capturedAt: new Date().toISOString() }),
    });

  assert.equal((await post({})).status, 401);
  assert.equal((await post({ 'X-Telemetry-Key': 'tk' })).status, 202);
  const state = await waitFor(() => received(display, 'crowd-state').find((s) => s.count === 12));
  assert.equal(state.freshness, 'live');
  assert.equal(state.source.cameraId, 'cam-1');
});
