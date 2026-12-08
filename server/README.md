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
├── scripts/backup.js       Coherent checkpoint of state, audit log, sign-outs and screen sessions, with a manifest
├── scripts/restore.js      Verifies a backup and swaps it into a stopped relay's data folder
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
| `MANAGED_DISPLAYS` | Roster `id` (live) or `id:drill`; screens enroll with a one-time code (`POST /relay/displays/:id/enrollment` by an operator, then `POST /relay/displays/enroll`) and can be revoked (`POST /relay/displays/:id/revoke`). Sessions are saved hashed in `DATA_DIR/displays-<venue>.json`. Each incident reports its fixed roster per revision: expected, rendered, in view, missing, late |
| `PORT`, `HOST`, `CORS_ORIGINS`, `STATIC_DIR`, `TRUST_PROXY` | Bind address, allowed origins, built dashboard to serve, proxy trust |

## Incidents

- One active incident per mode (`live`, `drill`). Live screens never see drills.
- A change is applied to a copy, written to a temp file, fsynced and renamed (the folder is fsynced too), then broadcast. If the write fails nothing changes. A temp file left by a crash is ignored and overwritten.
- **Command contract (v1).** `incident:raise`, `incident:phase` and `incident:clear` must send `{ v: 1, requestId, issuedAt, ...args }`. `requestId` is 1–80 of `A-Z a-z 0-9 _ -`; `issuedAt` is when the action was first issued, in ms on the relay's clock (clients add the offset from `session.serverTime`). A missing or other `v` gets `unsupported_client` (reload the dashboard); a missing or malformed id or time gets `invalid_request`.
- The outcome of every accepted command, no-ops included, is saved in the same write as the change, before the reply, and kept 24 hours. A retry with the same id gets that saved outcome with `replayed: true` and the original `changed`, plus `superseded: true` if a newer change has replaced it. The same id with a different command or operator gets `request_id_reused`.
- A new id is accepted only if `issuedAt` is within 5 minutes of the relay's clock: later gets `clock_skew`, earlier gets `request_expired`. So an id the relay has forgotten can never act again, and a command lost for more than 5 minutes must be started again on purpose.
- Recovery: a timeout or lost connection is "not confirmed". The dashboard keeps the command (in session storage, so a reload keeps it too) and retries it with the same id only when the operator presses Retry. Every answer is then confirmed, refused with a reason, or still not confirmed.
- Concurrent commands are applied one at a time. Two different raises: one wins, the other gets `active_incident_exists` with the active incident. Two clears: one clears, the other is a no-op. A phase change racing a clear lands before it or gets `incident_cleared`. A clear or phase for an incident that was replaced gets `not_found`.
- Raising a different hazard while one is active needs `replaces: <active id>`, otherwise `active_incident_exists`.
- Each incident freezes the venue wording, assembly point, help contact and `venueRevision` (hash of the venue file) at raise time, so every screen and the speech agree even if the venue file changes.
- Earthquakes start in phase `shelter` (no routes). An operator moves them to `evacuate` with `incident:phase`, which is a new revision every screen follows.
- Displays report `received`, `rendered` and `visible` (drawn while the page was in view) for every revision, the all-clear included. None of these means someone read it.
- Audit entries are written in the same commit and appended to `audit-<venue>.jsonl` afterwards. A line cut short by a crash is skipped when reading, and the next append starts on a new line.

## Socket.IO

Operators connect with `auth: { token }`; screens with `auth: { clientType, audience, deviceId }`, enrolled screens adding `deviceSession`. `session` carries `serverTime` and `commandVersion`.

| Direction | Event | Payload |
| --- | --- | --- |
| operator → relay | `incident:raise` (ack) | `{ v: 1, hazard, mode, source, requestId, issuedAt, replaces? }` |
| operator → relay | `incident:clear` (ack) | `{ v: 1, incidentId, requestId, issuedAt }` |
| operator → relay | `incident:phase` (ack) | `{ v: 1, incidentId, phase: "evacuate", requestId, issuedAt }` |
| screen → relay | `incident:receipt` | `{ incidentId, revision, stage: "received" \| "rendered" \| "visible" }` |
| relay → client | `session`, `incident-snapshot`, `incident`, `crowd-state` | venue, active incidents on connect, changes, crowd level |
| relay → operators | `devices`, `managed-displays`, `incident-receipts`, `session-ended` | connected screens, enrolled roster, per-revision receipts, token expired or revoked |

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

`npm run backup -- <DATA_DIR> <destination> [--keep N]` writes `crowdshield-<time>/` with a format-1 manifest (venue, revision, SHA-256, size, mode). It is safe while the relay runs: it keeps a copy only if the state file did not change while it read, and the audit log is not ahead of it. The destination must not be inside `DATA_DIR`.

`npm run restore -- <backup> <DATA_DIR> [--venue id] [--allow-older]` verifies every file. It refuses while a relay holds `DATA_DIR/relay.lock`, and it refuses a backup older than the current state. It moves the old files to `pre-restore-<time>/`. See [`docs/OPERATIONS.md`](../docs/OPERATIONS.md).

## Crowd telemetry

One feed is authoritative: CrowdVision polling when `CROWDVISION_URL` is set, otherwise push to `/relay/telemetry`, or the simulator with `SIMULATE_CROWD=1`. A polled reading is used only when it names the configured camera, says it is `streaming`, says its source kind (`device` or `network` is live, `file` is a recording) and has a capture time. Otherwise the crowd state turns `unavailable` at once with a `reason` such as `engine_unreachable`, `camera_capture_lost` or `wrong_camera`; operators still see the last count and its age, public screens see none.
