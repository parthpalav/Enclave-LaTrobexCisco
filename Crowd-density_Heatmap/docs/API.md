# API Reference

Base URL: `http://<host>:8000/api/v1`
Interactive docs (Swagger UI): `http://<host>:8000/docs`
OpenAPI JSON: `http://<host>:8000/openapi.json`

All request/response bodies are JSON unless noted. Timestamps are UNIX epoch
seconds (analytics payloads) or ISO-8601 (DB-backed history).

---

## Health

### `GET /health`

```json
{
  "status": "ok",
  "version": "1.0.0",
  "environment": "production",
  "device": "cpu",
  "cameras_active": 1,
  "uptime_seconds": 1284.3,
  "storage_ok": true,
  "storage_write_failures": 0,
  "cameras_restored": true,
  "pending_camera_changes": 0
}
```

`status` is `degraded` while the database is unreachable, the schema is not applied, saved
cameras have not been restored yet, or camera changes are waiting to be saved. The engine keeps
retrying every 10 s and restores saved cameras on its own once the database returns. With
`REQUIRE_DATABASE=true` (set in `deploy/compose.yaml`) a degraded engine answers `503`.

---

## Camera

### `POST /camera/add`

Register, update or replace a camera.

```json
{
  "camera_id": "cam-01",
  "name": "Main Gate",
  "source": "rtsp://192.168.1.10:554/stream1",
  "location": "North Entrance",
  "enabled": true,
  "crowd_overcrowded_threshold": 40
}
```

`source` is a webcam index (`"0"`), an `rtsp`/`rtsps`/`http`/`https`/`rtmp` URL, or a file
inside an approved media folder (`MEDIA_ROOTS`).

- Same id, same source: thresholds change in place.
- Same id, new source: the new source must deliver a processed frame within
  `REPLACE_READY_SECONDS` (default 20) or the current feed is kept (`503`).
- `enabled: false` saves the camera without running it.
- Each request takes a new generation for that camera. If a newer add or remove arrives
  while this one waits, this one gets `409` and changes nothing; the staged source is stopped.

**201** → `CameraStatus` with `state`, `source_kind` and `persisted`. `persisted: false` means
the database did not record it yet; it is saved automatically when the database returns.
`409` when `MAX_CAMERAS` is reached (a replacement waiting to start counts), `422` for a
source outside the policy.

### `POST /camera/remove`

```json
{ "camera_id": "cam-01" }
```

**200** → `{ "status": "removed", "camera_id": "cam-01", "persisted": true }`. The camera is
marked disabled and stopped; its history is kept. A removal always wins over a replacement
that started earlier. `404` if unknown.

### `GET /camera/list?include_disabled=false`

`CameraStatus[]` for running cameras, plus saved but stopped ones when `include_disabled=true`.

---

## Analytics

### `GET /analytics/current?camera_id=cam-01&fresh=false`

Latest analytics for one camera, with what kind of source produced it and whether it is current.

```json
{
  "camera_id": "cam-01",
  "timestamp": 1721650000.42,
  "captured_at": 1721650000.31,
  "people_count": 37,
  "crowd_level": "crowded",
  "state": "streaming",
  "source_kind": "network",
  "stale": false
}
```

`state` is one of `starting`, `streaming`, `capture_lost`, `inference_failed`,
`source_unavailable`, `stopped` or `not_running`. `source_kind` is `device`, `network` or
`file` (a recording). `fresh=true` answers `409` unless the reading is current, and `404` for a
camera that is not running. `404` if no analytics exist yet.

### `GET /analytics/history?camera_id=cam-01&minutes=30&limit=500`

Historical analytics (most recent first) from PostgreSQL. Returns
`AnalyticsOut[]` with ISO-8601 `timestamp` and `source_kind`, so recordings are marked.
`503` when the database read fails.

### `GET /analytics/alerts?camera_id=cam-01&limit=100`

Recent crowd alerts (threshold breaches).

```json
[
  {
    "id": 12,
    "camera_id": "cam-01",
    "timestamp": "2026-07-22T10:15:03Z",
    "level": "critical",
    "kind": "crowd",
    "message": "Crowd threshold exceeded: 62 people (≥50); density 0.91 (≥0.75)",
    "people_count": 62,
    "max_density": 0.91,
    "acknowledged": false
  }
]
```

---

## Heatmap & Streaming

### `GET /heatmap/latest?camera_id=cam-01`

```json
{
  "camera_id": "cam-01",
  "timestamp": 1721650000.42,
  "image": "data:image/jpeg;base64,/9j/4AAQ...",
  "people_count": 37,
  "max_density": 0.74
}
```

### `GET /stream/mjpeg?camera_id=cam-01&kind=overlay`

`multipart/x-mixed-replace` MJPEG stream. `kind` = `overlay` (heatmap) or `raw`
(original preview). Embed directly in an `<img src>`.

### `WS /stream/live?camera_id=cam-01&include_image=1&fps=15`

WebSocket. The server pushes a message per new frame:

```json
{
  "type": "frame",
  "status": { "camera_id": "cam-01", "running": true, "connected": true, "fps": 24.6, "people_count": 37, "last_frame_at": 1721650000.42 },
  "analytics": { "...": "see /analytics/current" },
  "image": "data:image/jpeg;base64,..."   // omitted when include_image=0
}
```

Query params: `camera_id` (required), `include_image` (`1`/`0`, default `1`),
`fps` (client cap, ≤ server `TARGET_FPS`).

---

## Error format

FastAPI standard:

```json
{ "detail": "Camera not found" }
```

Common codes: `404` unknown camera / no analytics, `409` camera limit reached,
`425` frame not processed yet, `422` validation error.
