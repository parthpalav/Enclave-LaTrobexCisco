const { test } = require('node:test');
const assert = require('node:assert/strict');

const { createCrowdState, publicCrowd } = require('../lib/crowdState');
const { startCameraPoll } = require('../services/crowdFeeds');
const { startRelay, waitFor, received, venue } = require('./helpers');

const silent = { info() {}, warn() {}, success() {}, alert() {} };

test('crowd state reports unavailable, live and stale honestly', () => {
  let clock = 1_000_000;
  const crowd = createCrowdState({ venue, now: () => clock });
  assert.equal(crowd.current().freshness, 'unavailable');
  assert.equal(crowd.current().count, null);

  // Status is measured against the camera's own zone, not the whole venue.
  const zone = venue.telemetry.coverage;
  crowd.update({ count: Math.ceil(zone.capacity * 0.9), capturedAt: clock, source: { kind: 'camera', cameraId: 'cam-1' } });
  assert.equal(crowd.current().status, 'DANGER');
  assert.equal(crowd.current().freshness, 'live');
  assert.equal(crowd.current().scopeName, zone.name);

  clock += (venue.telemetry.staleAfterSeconds + 1) * 1000;
  const stale = crowd.current();
  assert.equal(stale.freshness, 'stale');
  assert.equal(stale.status, 'UNKNOWN', 'a stale reading never claims a status');

  const cam = { kind: 'camera', cameraId: 'cam-1' };
  assert.equal(crowd.update({ count: 1, capturedAt: clock - 20_000, source: cam }), false, 'older samples are ignored');
  assert.throws(() => crowd.update({ count: -1, capturedAt: clock, source: cam }));
  assert.throws(() => crowd.update({ count: 1, capturedAt: clock, source: { kind: 'camera', cameraId: 'cam-9' } }), /only camera/);
  assert.throws(() => crowd.update({ count: 1, capturedAt: undefined, source: cam }), /timestamp/);
  assert.throws(() => crowd.update({ count: 1, capturedAt: clock + 60_000, source: cam }), /future/);
  assert.throws(() => crowd.update({ count: 1, capturedAt: clock - 3_600_000, source: cam }), /too old/);
});

test('recordings and simulations never reach the public live channel as live', () => {
  const clock = 1_000_000;
  const crowd = createCrowdState({ venue, now: () => clock });
  crowd.update({ count: 55, capturedAt: clock, source: { kind: 'recording', cameraId: 'cam-1' } });
  const full = crowd.current();
  assert.equal(full.freshness, 'recording');
  assert.equal(full.count, 55);
  const pub = publicCrowd(full);
  assert.equal(pub.count, null);
  assert.equal(pub.status, 'UNKNOWN');

  // Without a configured capacity a count is shown but no status is claimed.
  const bare = createCrowdState({ venue: { ...venue, telemetry: { ...venue.telemetry, coverage: undefined } }, now: () => clock });
  bare.update({ count: 5, capturedAt: clock, source: { kind: 'camera', cameraId: 'cam-1' } });
  assert.equal(bare.current().status, 'UNKNOWN');
  assert.equal(bare.current().freshness, 'live');
});

test('camera poll keeps a real zero distinct from an outage', async () => {
  const crowd = createCrowdState({ venue });
  let reply = { ok: true, json: async () => ({ people_count: 0, timestamp: Date.now() / 1000, state: 'streaming', source_kind: 'device' }) };
  const stop = startCameraPoll({ baseUrl: 'http://cv', cameraId: 'cam-1', crowd, logger: silent, intervalMs: 20, fetchImpl: async () => reply });
  await waitFor(() => crowd.current().freshness === 'live');
  assert.equal(crowd.current().count, 0);
  assert.equal(crowd.current().source.kind, 'camera');

  reply = { ok: false, status: 503 };
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(crowd.current().count, 0, 'outage does not overwrite the last real reading');

  // A camera that stopped streaming is not current, and a file is a recording.
  reply = { ok: true, json: async () => ({ people_count: 9, timestamp: Date.now() / 1000, state: 'capture_lost', source_kind: 'device' }) };
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(crowd.current().count, 0);
  reply = { ok: true, json: async () => ({ people_count: 9, timestamp: Date.now() / 1000, state: 'streaming', source_kind: 'file' }) };
  await waitFor(() => crowd.current().count === 9);
  stop();
  assert.equal(crowd.current().freshness, 'recording');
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

  const bad = await fetch(`${relay.url}/relay/telemetry`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Telemetry-Key': 'tk' },
    body: JSON.stringify({ count: 3, cameraId: 'cam-1' }),
  });
  assert.equal(bad.status, 400, 'a sample without a capture time is refused');
});
