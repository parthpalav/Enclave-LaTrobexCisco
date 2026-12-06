/**
 * Feeds that write into the crowd state. Each one labels its readings, so the
 * dashboard can always tell a live camera from a recording or a simulation.
 */

/** Polls CrowdVision for one configured camera. baseUrl includes the API prefix, e.g. http://localhost:8000/api/v1. */
function startCameraPoll({ baseUrl, cameraId, crowd, logger, intervalMs = 2000, fetchImpl = fetch }) {
  let lastError = null;
  const url = `${baseUrl.replace(/\/$/, '')}/analytics/current?camera_id=${encodeURIComponent(cameraId)}`;

  const tick = async () => {
    try {
      const res = await fetchImpl(url, { signal: AbortSignal.timeout(intervalMs) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const body = await res.json();
      if (!Number.isInteger(body.people_count) || typeof body.timestamp !== 'number') throw new Error('unexpected payload');
      // A camera that is not streaming has nothing current to say, even if it still holds an old frame.
      if (body.state && body.state !== 'streaming') throw new Error(`camera ${body.state}`);
      crowd.update({
        count: body.people_count,
        capturedAt: (typeof body.captured_at === 'number' ? body.captured_at : body.timestamp) * 1000,
        source: { kind: body.source_kind === 'file' ? 'recording' : 'camera', cameraId },
      });
      if (lastError) logger.success('Camera feed back', cameraId);
      lastError = null;
    } catch (err) {
      // Keep the last reading; it turns stale on its own and the screens say so.
      if (lastError !== err.message) logger.warn('Camera feed unavailable', `${cameraId}: ${err.message}`);
      lastError = err.message;
    }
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

module.exports = { startCameraPoll, startSimulation };
