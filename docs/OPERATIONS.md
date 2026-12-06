# CrowdShield operations runbook

For whoever runs a CrowdShield drill or pilot. Commands assume the Docker stack in `deploy/` and are run from the repository root. `dc` below means `docker compose -f deploy/compose.yaml --env-file deploy/.env`.

## 1. What a pilot covers

| Channel | In pilot scope | Notes |
| --- | --- | --- |
| Operator dashboard | Yes | Raise, phase change, clear, receipts, device roster |
| Attendee phone page (`/display`) | Yes | Only reaches phones that already have the page open |
| Enrolled billboards (`/billboard?device=&key=`) | Yes | The only screens with an expected count (`MANAGED_DISPLAYS`) |
| Spoken announcement in the dashboard | Yes | Plays on the operator machine only |
| SMS, phone calls, push notifications | **No** | The Make Call and Send SMS buttons are disabled placeholders |
| Venue PA, sirens, building fire panels | **No** | No integration. Use the venue's own systems in parallel |
| Flood detection, SEISMOS earthquake sensing | **No** | SEISMOS is a simulator and only starts drills |
| Crowd counts, cross-camera merge, forecasts | Evaluation only | Not calibrated against ground truth. Never the sole trigger for an alert |

CrowdShield adds a channel. It never replaces the venue's emergency plan, wardens or PA.

## 2. Deploy

1. `cp deploy/.env.example deploy/.env` and fill in every value. For live alerts you need all of these:
   - `OPERATOR_ACCOUNTS`: one named login per operator.
   - `CROWDSHIELD_SECRET`: from `openssl rand -hex 32`.
   - A checked venue file, mounted at `/app/config/venue.json`.
   - `MANAGED_DISPLAYS` for every billboard.
   - `ALLOWED_STREAM_HOSTS` for network cameras.
2. Start: `dc up -d --build`.
3. Leave `LIVE_ALERTS=disabled` until a drill has passed (section 7). With `enabled`, the relay refuses to start if the venue file fails the live-readiness check, and the log lists every problem.

## 3. Readiness checks

Run these after every deploy, restart or restore:

| Check | Command | Expect |
| --- | --- | --- |
| Containers | `dc ps` | All `running`, relay `healthy` |
| Relay | `curl -k https://<site>/relay/health` | `200`, `"healthy": true`, `"audit": {"pending": 0}` |
| CrowdVision | `curl -k -u <user>:<pass> https://<site>/api/v1/health` | `200` and `"status": "ok"`. `503 degraded` means the database or camera restore failed |
| Venue | `curl -k https://<site>/relay/venue` | The right venue name. `liveEnabled` matches what you intend |
| Screens | Dashboard, Connected devices | Every enrolled billboard listed as connected |

The relay health check returns 503 when the data volume cannot take a synced write, or when audit entries cannot be appended. Do not run a live incident while it is 503.

## 4. Backup and restore

- **Relay**: incident state, audit log and sign-outs, in the `relay-data` volume.
  - Back up: `dc exec relay node scripts/backup.js /data /data/backups`
  - Copy out: `docker cp "$(dc ps -q relay)":/data/backups ./relay-backups`
  - Each backup folder has a `manifest.json` with SHA-256 hashes.
  - Run it before and after every drill, and daily during a pilot.
- **CrowdVision**: `dc exec postgres pg_dump -U crowdvision crowdvision > crowdvision-$(date +%F).sql`
- **Control room**: camera tokens and calibrations live in the `control-room-data` volume. `docker cp` `/data` out of the container.

To restore the relay:

1. `dc stop relay`
2. Copy the backup's files into the volume. A temporary container works: `docker run --rm -v crowdshield_relay-data:/data -v "$PWD/relay-backups/<folder>":/b alpine sh -c 'cp /b/*.json /b/*.jsonl /data/'`
3. `dc start relay`, then run the section 3 checks. Receipt counts start empty; they are not persisted.

## 5. Cameras

- **Enroll a phone or laptop**: open `/control-room/phone` while signed in. It gets its own token.
- **Rotate a token**: enroll the same camera id again. The old token stops working immediately.
- **Remove a camera**: remove it in the control room (`POST /control-room/api/remove_camera`). This also revokes its token, so a sender that keeps uploading gets `401 revoked`. It stays out until an operator enrolls it again.
- **Inventory**: `GET /control-room/api/camera_tokens` shows each device, when it enrolled, and whether it is revoked or seeded.
- **Headless nodes**: they use `CAMERA_TOKENS`. A rotation or revocation saved in the token file always beats the seed after a restart.
- **Network cameras**: their host must be in `ALLOWED_STREAM_HOSTS`. Passwords in stream URLs are kept out of logs and API responses.

## 6. Credential rotation

| Secret | How | Effect |
| --- | --- | --- |
| Operator password | Edit `OPERATOR_ACCOUNTS`, then `dc up -d relay` | Removed accounts lose their sessions at restart |
| `CROWDSHIELD_SECRET` | New value, then `dc up -d relay` | Every operator session ends; everyone signs in again |
| `TELEMETRY_KEY` | New value, then restart the relay and every pusher | Old key gets 401 |
| `CAMERA_ADMIN_HASH` | `caddy hash-password`, then `dc up -d caddy` | Proxy login for `/api` and `/control-room` changes |
| Billboard keys | Edit `MANAGED_DISPLAYS`, restart the relay, reopen each billboard URL | A wrong key is refused at connect |
| `POSTGRES_PASSWORD` | `ALTER USER` in Postgres first, then `.env`, then `dc up -d crowdvision` | |

Rotate everything after a pilot, and right away if a laptop or phone with a session is lost.

## 7. Drill record

Fill one in for every drill. Keep it with the relay backup from the same day.

```
Date / time:            Venue / revision (venueRevision):
Operators (named):      Hazard and phase changes:
Raised at:              Cleared at:
Enrolled billboards: expected __ / rendered __ (missing: ______)
Attendee phones rendered: __
Time from raise to every billboard rendered: __ s
Anything shown wrong or late:
Network notes (Wi-Fi, mobile signal, captive portal):
Follow-ups and owner:
```

A pass needs three things:

- Every enrolled billboard rendered every revision, the all-clear included.
- No screen showed old or wrong guidance.
- The audit log (`GET /relay/incidents`) matches what the operators did.

## 8. Rollback

1. Back up the relay (section 4).
2. Check out the last good commit or tag: `git checkout <tag>`.
3. Rebuild and start: `dc up -d --build`.
4. Incident state and the audit log keep their file format across these releases. If a release ever changes the format, its notes will say so. In that case, restore the backup taken with that release.
5. Run the section 3 checks.

## 9. Measured load (loopback)

`cd server && npm run loadtest -- --displays 1000 --rounds 5` starts a relay on this machine and connects N drill screens over loopback. Each screen acknowledges every revision. The test times three things for each raise and clear:

- the operator's acknowledgement,
- each screen receiving the revision,
- the operator seeing every screen's "rendered" receipt.

Results on an Apple M4 with Node 26, with the load generator on the same CPU (5 rounds, 10 revisions):

| Screens | Operator ack p50 / p95 | Screen receives p50 / p95 | Every screen rendered p50 / p95 |
| --- | --- | --- | --- |
| 500 | 17 / 22 ms | 22 / 29 ms | 59 / 82 ms |
| 1000 | 21 / 27 ms | 31 / 43 ms | 107 / 151 ms |

These numbers measure the relay's own cost, including the synced disk write behind each acknowledgement. They do not cover venue Wi-Fi, mobile networks, phone sleep or browser throttling. Measure those in the drill (section 7).

## 10. Not done yet (before a live pilot)

- Field tests on the venue network, with real billboards and phones.
- Crowd counts calibrated against labelled footage from the venue's cameras.
- Receipts that survive a relay restart (today they reset).
- An outside review of the venue file and wording by the venue's safety officer.
