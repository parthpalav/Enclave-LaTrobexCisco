// Shared by the phone and laptop camera pages: enroll once for an upload token, then
// send frames with it and report what the dashboard actually said.
(function () {
  const key = (id) => 'crowdflow_token_' + id;
  const revokedKey = (id) => 'crowdflow_revoked_' + id;

  // After an operator removes this camera, it does not enroll itself again in the background.
  // Only pressing Start again (allowReenroll) does, which is a deliberate act by whoever holds the device.
  function allowReenroll(cameraId) {
    localStorage.removeItem(revokedKey(cameraId));
  }

  async function enroll(cameraId) {
    if (localStorage.getItem(revokedKey(cameraId))) {
      throw new Error('An operator removed this camera. Press Start again to enroll it anew.');
    }
    const saved = localStorage.getItem(key(cameraId));
    if (saved) return saved;
    const res = await fetch('api/enroll', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ camera_id: cameraId }),
    });
    if (!res.ok) throw new Error('The dashboard refused to enroll this camera (HTTP ' + res.status + ').');
    const { token } = await res.json();
    localStorage.setItem(key(cameraId), token);
    return token;
  }

  // Resolves to { ok, status, error }. A rejected token is forgotten so the next attempt re-enrolls.
  async function uploadFrame(cameraId, blob, deviceName) {
    const token = await enroll(cameraId);
    const fd = new FormData();
    fd.append('frame', blob, 'frame.jpg');
    fd.append('camera_id', cameraId);
    if (deviceName) fd.append('device_name', deviceName);
    let res;
    try {
      res = await fetch('api/stream_upload', { method: 'POST', body: fd, headers: { 'X-Camera-Token': token } });
    } catch (err) {
      return { ok: false, status: 0, error: 'Network error: ' + err.message };
    }
    if (res.ok) return { ok: true, status: res.status, error: null };
    if (res.status === 401) localStorage.removeItem(key(cameraId));
    let error = 'HTTP ' + res.status;
    try {
      const body = await res.json();
      error = body.error || error;
      if (body.error === 'revoked') {
        localStorage.setItem(revokedKey(cameraId), '1');
        error = 'An operator removed this camera. Press Start again to enroll it anew.';
      }
    } catch (_) { /* not JSON */ }
    return { ok: false, status: res.status, error };
  }

  window.CameraUpload = { enroll, uploadFrame, allowReenroll };
})();
