const MAX_FUTURE_SKEW_MS = 5_000;
const MAX_AGE_MS = 5 * 60_000;
const LIVE_KINDS = ['camera'];

/**
 * Latest crowd observation for the one configured camera, with its source, age
 * and the area it covers.
 *
 * - Only samples from the configured camera are accepted, with a real capture
 *   time inside a bounded clock skew. Poll and push feed the same state; the
 *   newest capture time wins, whichever path it came by.
 * - Status is measured against the capacity of the area the camera actually
 *   covers (venue.telemetry.coverage), never the whole venue by default.
 * - Only fresh readings from a real camera count as live. Recordings and
 *   simulations are labelled and kept off the public live channel.
 */
function createCrowdState({ venue, cameraId = venue.telemetry.cameraId, now = Date.now }) {
  const coverage = { scope: 'zone', name: `Camera ${cameraId}`, capacity: null, ...venue.telemetry.coverage };
  if (coverage.scope === 'venue' && !coverage.capacity) coverage.capacity = venue.capacity;
  let latest = null; // { count, capturedAt (ms), source: { kind, cameraId } }

  function update({ count, capturedAt, source }) {
    if (!Number.isInteger(count) || count < 0) throw new Error('count must be a non-negative integer');
    if (!source || source.cameraId !== cameraId) throw new Error(`only camera ${cameraId} is configured`);
    if (typeof capturedAt !== 'number' || !Number.isFinite(capturedAt)) throw new Error('capturedAt must be a timestamp');
    const t = now();
    if (capturedAt > t + MAX_FUTURE_SKEW_MS) throw new Error('capturedAt is in the future');
    if (capturedAt < t - MAX_AGE_MS) throw new Error('capturedAt is too old');
    if (latest && capturedAt <= latest.capturedAt) return false; // older or repeated sample
    latest = { count, capturedAt, source: { kind: source.kind, cameraId } };
    return true;
  }

  function current() {
    const base = {
      capacity: coverage.capacity,
      scope: coverage.scope,
      scopeName: coverage.name,
      staleAfterSeconds: venue.telemetry.staleAfterSeconds,
    };
    if (!latest) return { ...base, count: null, status: 'UNKNOWN', freshness: 'unavailable', source: null, capturedAt: null, ageSeconds: null };

    const ageSeconds = Math.max(0, Math.round((now() - latest.capturedAt) / 100) / 10);
    const fresh = ageSeconds <= venue.telemetry.staleAfterSeconds;
    let status = 'UNKNOWN';
    if (fresh && coverage.capacity > 0) {
      const ratio = latest.count / coverage.capacity;
      status = ratio >= venue.thresholds.danger ? 'DANGER' : ratio >= venue.thresholds.warning ? 'WARNING' : 'SAFE';
    }
    let freshness = 'stale';
    if (fresh) freshness = LIVE_KINDS.includes(latest.source.kind) ? 'live' : latest.source.kind; // 'recording' or 'simulated'

    return { ...base, count: latest.count, status, freshness, source: latest.source, capturedAt: new Date(latest.capturedAt).toISOString(), ageSeconds };
  }

  return { update, current, cameraId };
}

/** What public live screens may see: a count and status only when they come from a live camera. */
function publicCrowd(state) {
  if (state.freshness === 'live') return state;
  return { ...state, count: null, status: 'UNKNOWN' };
}

module.exports = { createCrowdState, publicCrowd };
