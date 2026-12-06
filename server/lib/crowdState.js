/**
 * Latest crowd observation for the venue, with its source and age.
 * Status is only reported while the observation is fresh; a stale or missing
 * reading is shown as such instead of falling back to "safe" or zero.
 */
function createCrowdState({ venue, now = Date.now }) {
  let latest = null; // { count, capturedAt (ms), source: { kind, cameraId } }

  function update({ count, capturedAt, source }) {
    if (!Number.isInteger(count) || count < 0) throw new Error('count must be a non-negative integer');
    const at = typeof capturedAt === 'number' && Number.isFinite(capturedAt) ? capturedAt : now();
    if (latest && at < latest.capturedAt) return false; // out-of-order sample
    latest = { count, capturedAt: at, source };
    return true;
  }

  function current() {
    const base = { capacity: venue.capacity, staleAfterSeconds: venue.telemetry.staleAfterSeconds };
    if (!latest) return { ...base, count: null, status: 'UNKNOWN', freshness: 'unavailable', source: null, capturedAt: null, ageSeconds: null };

    const ageSeconds = Math.max(0, Math.round((now() - latest.capturedAt) / 100) / 10);
    const fresh = ageSeconds <= venue.telemetry.staleAfterSeconds;
    const ratio = latest.count / venue.capacity;
    let status = 'SAFE';
    if (ratio >= venue.thresholds.danger) status = 'DANGER';
    else if (ratio >= venue.thresholds.warning) status = 'WARNING';

    return {
      ...base,
      count: latest.count,
      status: fresh ? status : 'UNKNOWN',
      freshness: fresh ? 'live' : 'stale',
      source: latest.source,
      capturedAt: new Date(latest.capturedAt).toISOString(),
      ageSeconds,
    };
  }

  return { update, current };
}

module.exports = { createCrowdState };
