const { test } = require('node:test');
const assert = require('node:assert/strict');

const { createCrowdState, publicCrowd } = require('../lib/crowdState');
const { startCameraPoll, admitReading } = require('../services/crowdFeeds');
const { startRelay, waitFor, received, venue } = require('./helpers');

const silent = { info() {}, warn() {}, success() {}, alert() {} };
// The approved installation: camera cam-1 on the source CrowdVision fingerprints as fp-1.
const bound = { ...venue, telemetry: { ...venue.telemetry, sourceFingerprint: 'fp-1' } };

test('crowd state reports unavailable, live and stale honestly', () => {
  let clock = 1_000_000;
  const crowd = createCrowdState({ venue: bound, now: () => clock });
  assert.equal(crowd.current().freshness, 'unavailable');
  assert.equal(crowd.current().count, null);

  // Status is measured against the camera's own zone, not the whole venue.
  const zone = venue.telemetry.coverage;
  crowd.update({ count: Math.ceil(zone.capacity * 0.9), capturedAt: clock, source: { kind: 'camera', cameraId: 'cam-1', fingerprint: 'fp-1' } });
  assert.equal(crowd.current().status, 'DANGER');
  assert.equal(crowd.current().freshness, 'live');
  assert.equal(crowd.current().scopeName, zone.name);

  clock += (venue.telemetry.staleAfterSeconds + 1) * 1000;
  const stale = crowd.current();
  assert.equal(stale.freshness, 'stale');
  assert.equal(stale.status, 'UNKNOWN', 'a stale reading never claims a status');

  const cam = { kind: 'camera', cameraId: 'cam-1', fingerprint: 'fp-1' };
  assert.equal(crowd.update({ count: 1, capturedAt: clock - 20_000, source: cam }), false, 'older samples are ignored');
  assert.throws(() => crowd.update({ count: -1, capturedAt: clock, source: cam }));
  assert.throws(() => crowd.update({ count: 1, capturedAt: clock, source: { ...cam, cameraId: 'cam-9' } }), /only camera/);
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
  const bare = createCrowdState({ venue: { ...bound, telemetry: { ...bound.telemetry, coverage: undefined } }, now: () => clock });
  bare.update({ count: 5, capturedAt: clock, source: { kind: 'camera', cameraId: 'cam-1', fingerprint: 'fp-1' } });
  assert.equal(bare.current().status, 'UNKNOWN');
  assert.equal(bare.current().freshness, 'live');
});

test('camera poll keeps a real zero distinct from an outage, and says why it is unavailable', async (t) => {
  const crowd = createCrowdState({ venue: bound, authority: 'poll' });
  const reading = (extra = {}) => ({
    ok: true,
    status: 200,
    json: async () => ({ camera_id: 'cam-1', people_count: 0, captured_at: Date.now() / 1000, processed_at: Date.now() / 1000, state: 'streaming', source_kind: 'device', source_fingerprint: 'fp-1', generation: 'g1', observation_key: 'cam-1:g1:1', ...extra }),
  });
  let reply = reading();
  const stop = startCameraPoll({ baseUrl: 'http://cv', cameraId: 'cam-1', crowd, logger: silent, intervalMs: 20, fetchImpl: async () => reply });
  t.after(stop);
  await waitFor(() => crowd.current().freshness === 'live');
  assert.equal(crowd.current().count, 0, 'an approved fresh empty frame shows zero');
  assert.equal(crowd.current().source.kind, 'camera');
  assert.equal(crowd.current().source.observationKey, 'cam-1:g1:1');
  assert.ok(crowd.current().processedAt);

  // An outage drops the live badge at once, keeps the last count for operators, and gives a reason.
  reply = { ok: false, status: 503 };
  await waitFor(() => crowd.current().freshness === 'unavailable');
  assert.equal(crowd.current().reason, 'engine_http_503');
  assert.equal(crowd.current().count, 0, 'outage does not overwrite the last real reading');
  assert.equal(publicCrowd(crowd.current()).count, null);

  reply = reading({ state: 'capture_lost' });
  await waitFor(() => crowd.current().reason === 'camera_capture_lost');
  reply = reading({ state: 'inference_stalled' });
  await waitFor(() => crowd.current().reason === 'camera_inference_stalled');
  // Another source under the same camera id is not the approved installation.
  reply = reading({ people_count: 4, source_fingerprint: 'fp-other' });
  await waitFor(() => /not the approved installation/.test(crowd.current().reason || ''));
  assert.equal(crowd.current().freshness, 'unavailable');
  reply = reading({ people_count: 9, state: 'streaming', source_kind: 'file' });
  await waitFor(() => crowd.current().count === 9);
  assert.equal(crowd.current().freshness, 'recording');
});

test('only the approved installation, current run and full view count as a healthy live reading', () => {
  let clock = 1_000_000;
  const cam = (extra = {}) => ({ kind: 'camera', cameraId: 'cam-1', fingerprint: 'fp-1', generation: 'g2', ...extra });
  const crowd = createCrowdState({ venue: bound, now: () => clock });
  assert.throws(() => crowd.update({ count: 3, capturedAt: clock, source: cam({ fingerprint: 'fp-swapped' }) }), /not the approved installation/);
  assert.throws(() => crowd.update({ count: 3, capturedAt: clock, source: cam({ fingerprint: undefined }) }), /not the approved installation/);
  assert.throws(() => crowd.update({ count: 3, capturedAt: clock, source: { kind: 'recording', cameraId: 'cam-1', fingerprint: 'fp-x' } }), /not the approved/);

  crowd.update({ count: 0, capturedAt: clock, source: cam({ generation: 'g1' }) });
  clock += 1000;
  crowd.update({ count: 2, capturedAt: clock, source: cam() });
  // A late answer from the pipeline run that was replaced is refused, even with a newer capture time.
  assert.throws(() => crowd.update({ count: 50, capturedAt: clock + 500, source: cam({ generation: 'g1' }) }), /replaced/);
  assert.equal(crowd.current().count, 2);
  assert.equal(crowd.current().freshness, 'live');

  // No approved fingerprint: the reading is shown to operators as unverified and never reaches live screens.
  const unbound = createCrowdState({ venue, now: () => clock });
  unbound.update({ count: 2, capturedAt: clock, source: cam() });
  assert.equal(unbound.current().freshness, 'unverified');
  assert.equal(publicCrowd(unbound.current()).count, null);

  // A partial view is a lower bound: it can warn but never says SAFE.
  const zone = bound.telemetry.coverage;
  const partial = createCrowdState({ venue: { ...bound, telemetry: { ...bound.telemetry, coverage: { ...zone, partial: true } } }, now: () => clock });
  partial.update({ count: 1, capturedAt: clock, source: cam() });
  assert.equal(partial.current().coverage, 'partial');
  assert.equal(partial.current().status, 'UNKNOWN');
  partial.update({ count: zone.capacity, capturedAt: clock + 1, source: cam() });
  assert.equal(partial.current().status, 'DANGER');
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
  const relay = await startRelay({ crowd: createCrowdState({ venue: bound }) });
  t.after(relay.close);
  const display = await relay.client({ clientType: 'attendee' });
  const post = (headers) =>
    fetch(`${relay.url}/relay/telemetry`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify({ count: 12, cameraId: 'cam-1', sourceKind: 'camera', sourceFingerprint: 'fp-1', capturedAt: new Date().toISOString() }),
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

test('the demo crowd fills past DANGER by itself and empties while a drill evacuates', (t) => {
  t.mock.timers.enable({ apis: ['setInterval', 'Date'], now: Date.parse('2026-12-09T10:00:00Z') });
  const { startSimulation } = require('../services/crowdFeeds');
  const crowd = createCrowdState({ venue, authority: 'simulated' });
  let drill = null;
  const stop = startSimulation({ crowd, venue, store: { current: () => drill }, random: () => 0.5 });
  t.after(stop);
  const seen = [crowd.current().status];
  for (let i = 0; i < 30; i++) {
    t.mock.timers.tick(3000);
    seen.push(crowd.current().status);
  }
  assert.equal(seen[0], 'SAFE');
  assert.deepEqual([...new Set(seen)], ['SAFE', 'WARNING', 'DANGER'], 'climbs through each level in 90 s');
  assert.equal(crowd.current().freshness, 'simulated');
  drill = { state: 'active', phase: 'evacuate' };
  for (let i = 0; i < 15; i++) t.mock.timers.tick(3000);
  assert.equal(crowd.current().status, 'SAFE', 'an evacuation empties it within 45 s');
  for (let i = 0; i < 10; i++) t.mock.timers.tick(3000);
  assert.ok(crowd.current().count <= crowd.current().capacity * 0.1, 'nearly empty after 75 s');
});
