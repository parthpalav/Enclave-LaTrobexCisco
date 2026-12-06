const { test } = require('node:test');
const assert = require('node:assert/strict');

const { createCrowdState, publicCrowd } = require('../lib/crowdState');
const { startCameraPoll, admitReading } = require('../services/crowdFeeds');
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

test('camera poll keeps a real zero distinct from an outage, and says why it is unavailable', async (t) => {
  const crowd = createCrowdState({ venue, authority: 'poll' });
  const reading = (extra = {}) => ({
    ok: true,
    status: 200,
    json: async () => ({ camera_id: 'cam-1', people_count: 0, captured_at: Date.now() / 1000, state: 'streaming', source_kind: 'device', ...extra }),
  });
  let reply = reading();
  const stop = startCameraPoll({ baseUrl: 'http://cv', cameraId: 'cam-1', crowd, logger: silent, intervalMs: 20, fetchImpl: async () => reply });
  t.after(stop);
  await waitFor(() => crowd.current().freshness === 'live');
  assert.equal(crowd.current().count, 0);
  assert.equal(crowd.current().source.kind, 'camera');

  // An outage drops the live badge at once, keeps the last count for operators, and gives a reason.
  reply = { ok: false, status: 503 };
  await waitFor(() => crowd.current().freshness === 'unavailable');
  assert.equal(crowd.current().reason, 'engine_http_503');
  assert.equal(crowd.current().count, 0, 'outage does not overwrite the last real reading');
  assert.equal(publicCrowd(crowd.current()).count, null);

  reply = reading({ state: 'capture_lost' });
  await waitFor(() => crowd.current().reason === 'camera_capture_lost');
  reply = reading({ people_count: 9, state: 'streaming', source_kind: 'file' });
  await waitFor(() => crowd.current().count === 9);
  assert.equal(crowd.current().freshness, 'recording');
});

test('a reading without full provenance is never admitted', () => {
  const ok = { camera_id: 'cam-1', people_count: 3, captured_at: 1, state: 'streaming', source_kind: 'network' };
  assert.equal(admitReading(ok, 'cam-1').kind, 'camera');
  const cases = {
    wrong_camera: { camera_id: 'cam-2' },
    no_capture_time: { captured_at: undefined },
    no_state: { state: undefined },
    camera_inference_failed: { state: 'inference_failed' },
    unknown_source_kind: { source_kind: undefined },
    bad_count: { people_count: -1 },
  };
  for (const [reason, change] of Object.entries(cases)) {
    assert.equal(admitReading({ ...ok, ...change }, 'cam-1').reason, reason);
  }
  assert.equal(admitReading({ ...ok, source_kind: 'file' }, 'cam-1').kind, 'recording');
});

test('telemetry endpoint needs the key and reaches displays', async (t) => {
  const relay = await startRelay({ crowd: createCrowdState({ venue }) });
  t.after(relay.close);
  const display = await relay.client({ clientType: 'attendee' });
  const post = (headers) =>
    fetch(`${relay.url}/relay/telemetry`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify({ count: 12, cameraId: 'cam-1', sourceKind: 'camera', capturedAt: new Date().toISOString() }),
    });

  assert.equal((await post({})).status, 401);
  assert.equal((await post({ 'X-Telemetry-Key': 'tk' })).status, 202);
  const state = await waitFor(() => received(display, 'crowd-state').find((s) => s.count === 12));
  assert.equal(state.freshness, 'live');
  assert.equal(state.source.cameraId, 'cam-1');

  const bad = await fetch(`${relay.url}/relay/telemetry`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Telemetry-Key': 'tk' },
    body: JSON.stringify({ count: 3, cameraId: 'cam-1', sourceKind: 'camera' }),
  });
  assert.equal(bad.status, 400, 'a sample without a capture time is refused');
  const unlabelled = await fetch(`${relay.url}/relay/telemetry`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Telemetry-Key': 'tk' },
    body: JSON.stringify({ count: 3, cameraId: 'cam-1', capturedAt: Date.now() }),
  });
  assert.equal(unlabelled.status, 400, 'a sample that does not say what produced it is refused');
});

test('push is refused while the relay polls CrowdVision', async (t) => {
  const relay = await startRelay({ crowd: createCrowdState({ venue, authority: 'poll' }) });
  t.after(relay.close);
  const res = await fetch(`${relay.url}/relay/telemetry`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Telemetry-Key': 'tk' },
    body: JSON.stringify({ count: 3, cameraId: 'cam-1', sourceKind: 'camera', capturedAt: Date.now() }),
  });
  assert.equal(res.status, 409);
  assert.equal((await res.json()).error, 'poll_is_authoritative');
});
