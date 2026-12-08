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
 * - The approved installation is venue.telemetry.sourceFingerprint (CrowdVision reports it for
 *   each camera). A different source under the same camera id is refused; with no fingerprint
 *   configured a camera reading is 'unverified', never 'live'. A reading from a pipeline run
 *   that has since been replaced (an old generation) is refused.
 * - coverage.partial: true says the camera sees only part of its named area, so a count is a
 *   lower bound: it can raise WARNING or DANGER but never claims SAFE.
 */
const KINDS = ['camera', 'recording', 'simulated'];

/**
 * authority says which feed may write: 'poll' (CrowdVision), 'push' (POST /relay/telemetry)
 * or 'simulated'. Only that feed is accepted, so two feeds can never disagree on screen.
 */
function createCrowdState({ venue, cameraId = venue.telemetry.cameraId, authority = 'push', now = Date.now }) {
  const coverage = { scope: 'zone', name: `Camera ${cameraId}`, capacity: null, ...venue.telemetry.coverage };
  if (coverage.scope === 'venue' && !coverage.capacity) coverage.capacity = venue.capacity;
  const approvedFingerprint = venue.telemetry.sourceFingerprint || null;
  let latest = null; // { count, capturedAt (ms), processedAt, source: { kind, cameraId, fingerprint, generation, observationKey } }
  const retired = []; // generations replaced by a newer pipeline run, newest last
  let outage = null; // { reason, at } when the feed says it has nothing current

  /** The feed failed or the camera is not streaming. Screens drop the reading at once, with the reason. */
  function markUnavailable(reason) {
    outage = { reason: String(reason).slice(0, 120), at: now() };
  }

  function update({ count, capturedAt, processedAt = null, source }) {
    if (!source || !KINDS.includes(source.kind)) throw new Error(`source kind must be one of ${KINDS.join(', ')}`);
    if (!Number.isInteger(count) || count < 0) throw new Error('count must be a non-negative integer');
    if (!source || source.cameraId !== cameraId) throw new Error(`only camera ${cameraId} is configured`);
    const fingerprint = source.fingerprint || null;
    if (approvedFingerprint && source.kind !== 'simulated' && fingerprint !== approvedFingerprint) {
      throw new Error(`source ${fingerprint || '(none)'} is not the approved installation for camera ${cameraId}`);
    }
    const generation = source.generation || null;
    if (generation && retired.includes(generation)) throw new Error(`generation ${generation} was replaced by a newer run`);
    if (typeof capturedAt !== 'number' || !Number.isFinite(capturedAt)) throw new Error('capturedAt must be a timestamp');
    const t = now();
    if (capturedAt > t + MAX_FUTURE_SKEW_MS) throw new Error('capturedAt is in the future');
    if (capturedAt < t - MAX_AGE_MS) throw new Error('capturedAt is too old');
    if (latest && capturedAt <= latest.capturedAt) return false; // older or repeated sample
    if (latest?.source.generation && generation !== latest.source.generation) {
      retired.push(latest.source.generation);
      if (retired.length > 20) retired.shift();
    }
    const observationKey = source.observationKey || null;
    latest = { count, capturedAt, processedAt, source: { kind: source.kind, cameraId, fingerprint, generation, observationKey } };
    outage = null;
    return true;
  }

  function current() {
    const base = {
      capacity: coverage.capacity,
      scope: coverage.scope,
      scopeName: coverage.name,
      coverage: coverage.partial ? 'partial' : 'full',
      venueRevision: venue.revision || null,
      staleAfterSeconds: venue.telemetry.staleAfterSeconds,
    };
    if (!latest) return { ...base, count: null, status: 'UNKNOWN', freshness: 'unavailable', reason: outage?.reason || 'no_reading', source: null, capturedAt: null, processedAt: null, ageSeconds: null };

    const ageSeconds = Math.max(0, Math.round((now() - latest.capturedAt) / 100) / 10);
    const fresh = ageSeconds <= venue.telemetry.staleAfterSeconds;
    let status = 'UNKNOWN';
    if (fresh && coverage.capacity > 0) {
      const ratio = latest.count / coverage.capacity;
      status = ratio >= venue.thresholds.danger ? 'DANGER' : ratio >= venue.thresholds.warning ? 'WARNING' : 'SAFE';
      if (coverage.partial && status === 'SAFE') status = 'UNKNOWN'; // people out of view may fill the rest
    }
    let freshness = 'stale';
    if (fresh) freshness = LIVE_KINDS.includes(latest.source.kind) ? 'live' : latest.source.kind; // 'recording' or 'simulated'
    if (freshness === 'live' && !approvedFingerprint) freshness = 'unverified';
    const times = { capturedAt: new Date(latest.capturedAt).toISOString(), processedAt: latest.processedAt ? new Date(latest.processedAt).toISOString() : null };
    // Operators still see the last count and its age, but nothing is claimed as current.
    if (outage) return { ...base, count: latest.count, status: 'UNKNOWN', freshness: 'unavailable', reason: outage.reason, source: latest.source, ...times, ageSeconds };

    return { ...base, count: latest.count, status, freshness, source: latest.source, ...times, ageSeconds };
  }

  return { update, markUnavailable, current, cameraId, authority };
}

/** What public live screens may see: a count and status only when they come from a live camera. */
function publicCrowd(state) {
  if (state.freshness === 'live') return state;
  return { ...state, count: null, status: 'UNKNOWN' };
}

module.exports = { createCrowdState, publicCrowd };
