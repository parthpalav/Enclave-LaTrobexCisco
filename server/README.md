# CrowdShield relay

Node.js, Express and Socket.IO. The relay signs in operators, stores incidents, sends them to attendee phones and billboards, tracks delivery receipts and reports the crowd level from one CrowdVision camera.

## Layout

```
server/
├── server.js               Entry point: reads env, loads the venue, starts the relay and the crowd feed
├── app.js                  Express routes under /relay and the Socket.IO server
├── socket/socketHandler.js Connections, audiences, incident commands and receipts
├── lib/
│   ├── auth.js             Signed operator tokens, named accounts, revocation, telemetry key
│   ├── incidentStore.js    Incident state, written to disk before anyone sees it, plus the audit log
│   ├── crowdState.js       Latest camera reading, freshness and what each audience may see
│   └── venue.js            Venue file loader and the live-readiness check
├── services/crowdFeeds.js  CrowdVision poller and the SIMULATE_CROWD demo feed
├── scripts/backup.js       Copies state, audit log and sign-outs to a checked, timestamped folder
├── config/venue.json       Example venue (marked isExample, so drills only)
└── test/                   node:test suites, run with npm test
```

## Run

```bash
npm install
OPERATOR_PASSWORD='choose-one' CROWDSHIELD_SECRET='long-random-string' \
CROWDVISION_URL=http://localhost:8000/api/v1 CROWD_CAMERA_ID=cam-1 npm start
npm test
```

| Variable | Purpose |
| --- | --- |
| `OPERATOR_PASSWORD` / `OPERATOR_ACCOUNTS` | Shared password (drills only), or named logins `name:password,name:password`. Live alerts need named accounts. Sign-outs are saved in `DATA_DIR`; removing an account ends its sessions at the next restart. |
| `CROWDSHIELD_SECRET` | Signs session tokens; set it so sessions survive restarts |
| `LIVE_ALERTS=enabled` | Allow live alerts. Without it the relay runs drills only. With it, the relay will not start unless the venue file passes `liveReadiness` (not an example, help contact, assembly point, a message per hazard). |
| `VENUE_CONFIG` | Path to the venue file (default `config/venue.json`) |
| `CROWDVISION_URL`, `CROWD_CAMERA_ID` | Poll one CrowdVision camera (URL includes `/api/v1`) |
| `TELEMETRY_KEY` | Lets a camera service push readings to `POST /relay/telemetry` |
| `SIMULATE_CROWD=1` | Random demo numbers, shown only to operators and drill screens |
| `DATA_DIR` | Incident state, audit log and saved sign-outs (default `server/data`) |
| `MANAGED_DISPLAYS` | Enrolled billboards `id:key,id:key`; a wrong key is refused, and receipts report expected vs drawn |
| `PORT`, `HOST`, `CORS_ORIGINS`, `STATIC_DIR`, `TRUST_PROXY` | Bind address, allowed origins, built dashboard to serve, proxy trust |

## Incidents

- One active incident per mode (`live`, `drill`). Live screens never see drills.
- A change is applied to a copy, written to a temp file, fsynced and renamed (the folder is fsynced too), then broadcast. If the write fails nothing changes. A temp file left by a crash is ignored and overwritten.
- Each command carries a `requestId` and the time it was first issued (`issuedAt`, ms). The outcome of every accepted command, no-ops included, is saved in the same write for 24 hours. A retry returns that outcome; a different command or operator with the same id gets `request_id_reused`; an id older than the window gets `request_expired`.
- Raising a different hazard while one is active needs `replaces: <active id>`, otherwise `active_incident_exists`.
- Each incident freezes the venue wording, assembly point, help contact and `venueRevision` (hash of the venue file) at raise time, so every screen and the speech agree even if the venue file changes.
- Earthquakes start in phase `shelter` (no routes). An operator moves them to `evacuate` with `incident:phase`, which is a new revision every screen follows.
- Displays report `received` and `rendered` for every revision, the all-clear included. "Rendered" means the screen drew it, not that someone read it.
- Audit entries are written in the same commit and appended to `audit-<venue>.jsonl` afterwards. A line cut short by a crash is skipped when reading, and the next append starts on a new line.

## Socket.IO

Operators connect with `auth: { token }`; screens with `auth: { clientType, audience, deviceId }`.

| Direction | Event | Payload |
| --- | --- | --- |
| operator → relay | `incident:raise` (ack) | `{ hazard, mode, source, requestId, issuedAt, replaces? }` |
| operator → relay | `incident:clear` (ack) | `{ incidentId, requestId, issuedAt }` |
| operator → relay | `incident:phase` (ack) | `{ incidentId, phase: "evacuate", requestId, issuedAt }` |
| screen → relay | `incident:receipt` | `{ incidentId, revision, stage: "received" \| "rendered" }` |
| relay → client | `session`, `incident-snapshot`, `incident`, `crowd-state` | venue, active incidents on connect, changes, crowd level |
| relay → operators | `devices`, `incident-receipts`, `session-ended` | connected screens, receipt counts, token expired or revoked |

## HTTP

| Method | Path | Notes |
| --- | --- | --- |
| POST | `/relay/auth/login` | `{ password }` or `{ name, password }`; too many failures from one address get 429 |
| POST | `/relay/auth/logout` | Revokes the token |
| GET | `/relay/auth/session` | Checks a token |
| GET | `/relay/venue` | Public venue info, including `liveEnabled` |
| GET | `/relay/incidents` | Current incidents and recent audit (operators) |
| POST | `/relay/telemetry` | `{ cameraId, count, capturedAt, sourceKind: "camera" \| "recording" }` with `X-Telemetry-Key`. Refused (409) while the relay polls CrowdVision, or if the reading is from another camera or too old. |
| GET | `/relay/health` | Readiness: 503 unless the data folder takes a synced write and no audit entries are waiting (it retries them first). Used by the container healthcheck. |
| GET | `/health` | Liveness only |

Receipt counts are kept in memory and reset on restart.

## Backup

`npm run backup -- <DATA_DIR> <destination>` copies the incident state, audit log and saved sign-outs into `crowdshield-<time>/` with a SHA-256 manifest, after checking each state file parses. It is safe while the relay runs. To restore, stop the relay, copy the files back into `DATA_DIR`, start it and check `/relay/health`. See [`docs/OPERATIONS.md`](../docs/OPERATIONS.md).

## Crowd telemetry

One feed is authoritative: CrowdVision polling when `CROWDVISION_URL` is set, otherwise push to `/relay/telemetry`, or the simulator with `SIMULATE_CROWD=1`. A polled reading is used only when it names the configured camera, says it is `streaming`, says its source kind (`device` or `network` is live, `file` is a recording) and has a capture time. Otherwise the crowd state turns `unavailable` at once with a `reason` such as `engine_unreachable`, `camera_capture_lost` or `wrong_camera`; operators still see the last count and its age, public screens see none.
