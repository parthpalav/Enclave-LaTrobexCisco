// Shared by the phone and laptop camera pages: enroll once for an upload token, then
// send frames with it and report what the dashboard actually said.
(function () {
  const key = (id) => 'crowdflow_token_' + id;

  async function enroll(cameraId) {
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
      error = (await res.json()).error || error;
    } catch (_) { /* not JSON */ }
    return { ok: false, status: res.status, error };
  }

  window.CameraUpload = { enroll, uploadFrame };
})();
