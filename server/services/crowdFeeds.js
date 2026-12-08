/**
 * Feeds that write into the crowd state. Each one labels its readings, so the
 * dashboard can always tell a live camera from a recording or a simulation.
 */

const LIVE_SOURCE_KINDS = ['device', 'network'];

/**
 * Checks one CrowdVision reading. Every field that decides whether it may be shown as live must be
 * present and match: camera id, streaming state, source kind and capture time. Returns a reason
 * when it can not be used.
 */
function admitReading(body, cameraId) {
  if (!body || typeof body !== 'object') return { reason: 'bad_payload' };
  if (body.camera_id !== cameraId) return { reason: 'wrong_camera' };
  if (!Number.isInteger(body.people_count) || body.people_count < 0) return { reason: 'bad_count' };
  if (typeof body.captured_at !== 'number' || !Number.isFinite(body.captured_at)) return { reason: 'no_capture_time' };
  if (body.state !== 'streaming') return { reason: body.state ? `camera_${body.state}` : 'no_state' };
  let kind = null;
  if (LIVE_SOURCE_KINDS.includes(body.source_kind)) kind = 'camera';
  else if (body.source_kind === 'file') kind = 'recording';
  else return { reason: 'unknown_source_kind' };
  const ms = (v) => (typeof v === 'number' && Number.isFinite(v) ? v * 1000 : null);
  return {
    count: body.people_count,
    capturedAt: body.captured_at * 1000,
    processedAt: ms(body.processed_at),
    kind,
    fingerprint: body.source_fingerprint || null,
    generation: body.generation || null,
    observationKey: body.observation_key || null,
  };
}

/** Polls CrowdVision for one configured camera. baseUrl includes the API prefix, e.g. http://localhost:8000/api/v1. */
function startCameraPoll({ baseUrl, cameraId, crowd, logger, intervalMs = 2000, fetchImpl = fetch }) {
  let lastError = null;
  const url = `${baseUrl.replace(/\/$/, '')}/analytics/current?camera_id=${encodeURIComponent(cameraId)}`;

  const fail = (reason) => {
    crowd.markUnavailable(reason);
    if (lastError !== reason) logger.warn('Camera feed unavailable', `${cameraId}: ${reason}`);
    lastError = reason;
  };

  const tick = async () => {
    let body;
    try {
      const res = await fetchImpl(url, { signal: AbortSignal.timeout(intervalMs) });
      if (res.status === 404) return fail('camera_not_running');
      if (!res.ok) return fail(`engine_http_${res.status}`);
      body = await res.json();
    } catch {
      return fail('engine_unreachable');
    }
    const reading = admitReading(body, cameraId);
    if (reading.reason) return fail(reading.reason);
    try {
      const { count, capturedAt, processedAt, kind, fingerprint, generation, observationKey } = reading;
      crowd.update({ count, capturedAt, processedAt, source: { kind, cameraId, fingerprint, generation, observationKey } });
    } catch (err) {
      return fail(`rejected: ${err.message}`);
    }
    if (lastError) logger.success('Camera feed back', cameraId);
    lastError = null;
  };

  tick();
  const timer = setInterval(tick, intervalMs);
  return () => clearInterval(timer);
}

/** Random demo numbers, always labelled as simulated and never shown as live. */
function startSimulation({ crowd, venue, intervalMs = 3000 }) {
  const tick = () =>
    crowd.update({
      count: Math.floor(Math.random() * venue.capacity),
      capturedAt: Date.now(),
      source: { kind: 'simulated', cameraId: crowd.cameraId },
    });
  tick();
  const timer = setInterval(tick, intervalMs);
  return () => clearInterval(timer);
}

module.exports = { startCameraPoll, startSimulation, admitReading };
