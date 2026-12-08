# CrowdShield operations runbook

For whoever runs a CrowdShield drill or pilot. Commands assume the Docker stack in `deploy/` and are run from the repository root. `dc` below means `docker compose -f deploy/compose.yaml --env-file deploy/.env`.

## 1. What a pilot covers

| Channel | In pilot scope | Notes |
| --- | --- | --- |
| Operator dashboard | Yes | Raise, phase change, clear, receipts, device roster |
| Attendee phone page (`/display`) | Yes | Only reaches phones that already have the page open |
| Enrolled billboards (one-time enrollment link from the dashboard) | Yes | The only screens with an expected count (`MANAGED_DISPLAYS`, `:drill` for the drill roster). The roster is fixed at raise; offline screens show as missing. Receipts say the app drew it and whether the page was in view; no person acknowledges anything |
| Spoken announcement in the dashboard | Yes | Plays on the operator machine only |
| Web push to attendee phones | Yes, opt-in | Reaches phones with the page closed once the attendee taps *Alert me even when this page is closed* on `/display`. Needs `VAPID_*` keys. iPhone and iPad: only from the page added to the Home Screen (iOS 16.4+). Delivery goes through Google, Apple and Mozilla push services; "accepted" means the push service took it, not that the phone showed it |
| SMS, phone calls | **No** | The Make Call and Send SMS buttons are disabled placeholders |
| Venue PA, sirens, building fire panels | **No** | No integration. Use the venue's own systems in parallel |
| Flood detection, SEISMOS earthquake sensing | **No** | SEISMOS is a simulator and only starts drills |
| Crowd counts, cross-camera merge, forecasts | Evaluation only | Not calibrated against ground truth. Never the sole trigger for an alert |

CrowdShield adds a channel. It never replaces the venue's emergency plan, wardens or PA.

## 2. Deploy

1. `cp deploy/.env.example deploy/.env` and fill in every value. For live alerts you need all of these:
   - `OPERATOR_ACCOUNTS`: one named login per operator.
   - `CROWDSHIELD_SECRET`: from `openssl rand -hex 32`.
   - A checked venue file, mounted at `/app/config/venue.json`.
   - `MANAGED_DISPLAYS` listing every billboard id, then enroll each from the dashboard (Digital Billboard → Enroll, open the link on that screen within 10 minutes).
   - `ALLOWED_STREAM_HOSTS` for network cameras.
2. Check the venue file and `.env` together: `node server/scripts/validate-deployment.js --env deploy/.env --venue <your venue.json> [--crowdvision https://<user>:<pass>@<site>/api/v1]`. It lists the named operators, enrolled screens, the approved camera, and what each hazard tells people and where it sends them (step-free or not), then every **ERROR** (blocks the release: example values left in `.env`, short secrets, duplicate operators, an old `MANAGED_DISPLAYS`, a camera that is not the approved source, and with live alerts every live-readiness problem) and **WARNING** (the release owner accepts these in writing, e.g. drills only, the packaged example venue, no approved camera). Exit code 1 means do not switch this release on. Keep the output with the release record; the relay applies the same live checks at startup.
3. Start: `dc up -d --build`.
4. Leave `LIVE_ALERTS=disabled` until a drill has passed (section 7). With `enabled`, the relay refuses to start if the venue file fails the live-readiness check, and the log lists every problem.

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

### Release check (before promoting a build)

`scripts/release-check.sh` builds the six services in a throwaway Compose project (`deploy/compose.ci.yaml` on top of `compose.yaml`: loopback port 8443, live alerts forced off, a venue copy with a 20 s all-clear, random secrets). It then:

1. writes `release-evidence/release-manifest.json`: the commit, whether the tree was clean, every service's image id, and SHA-256 of the resolved Compose config, the Caddyfile and `venue.json`
2. checks HTTPS with Caddy's own local CA, plus relay and CrowdVision health
3. runs `e2e/release.spec.ts` in Chromium, Firefox and WebKit: sign-in, earthquake drill, evacuate, relay outage and recovery, keyboard End drill, all-clear expiry on phones with clocks 10 min fast and slow, late joins, live screens that stay idle throughout, then incident history: open the ended drill, acknowledge it, export it
4. checks the control-room state survives a container replacement and a restore from `docker cp`, and saves the deployment report (`deployment-report.txt`)
5. runs `e2e/restore-drill.mjs`: a backup, then restores killed from outside just before the state file is installed (with the staged copy damaged and intact), `--recover`, a clean rollback, and refusal of an old `id:key` display list and the `985102e` venue file

CI runs it on every pull request (job "Release check") and keeps `release-evidence/` as an artifact. Staging evidence must come from the images you will promote: compare their ids with the manifest. Locally: `cd e2e && npm ci && npx playwright install`, then `scripts/release-check.sh`. `KEEP_STACK=1` leaves the stack up; `PLAYWRIGHT_ARGS="--project chromium"` picks browsers. Playwright's Firefox does not start on macOS 27, so run Firefox in the `mcr.microsoft.com/playwright` image or rely on CI.

## 4. Backup and restore

- **Relay**: incident state, audit log, sign-outs and enrolled-screen sessions, in the `relay-data` volume.
  - Back up: `dc exec relay node scripts/backup.js /data /backups --keep 14`
  - Copy off the host: `docker cp "$(dc ps -q relay)":/backups ./relay-backups`, then move that folder to other storage. The `relay-backups` volume is on the same disk as the data, and the script warns about this.
  - Safe while the relay runs. The script keeps a copy only if no command landed while it read, and it tries 5 times. If commands keep landing, it writes nothing and exits 1, so run it again.
  - Each backup is `crowdshield-<time>/` with mode 700, files 600, and a `manifest.json` (format 1, venue, revision, SHA-256, size, mode). It appears only once it is complete. `--keep N` deletes all but the newest N.
  - Run it before and after every drill, and daily during a pilot.
- **CrowdVision**: `dc exec postgres pg_dump -U crowdvision crowdvision > crowdvision-$(date +%F).sql`
- **Control room**: camera tokens, slot assignments (`cctv_device_slots.json`) and floor calibrations (`camera_calibrations.json`) live in the `control-room-data` volume (`CONTROL_ROOM_STATE_DIR=/data`). `docker cp` `/data` out of the container. On first start after an upgrade, the slot and calibration files shipped in the image seed the volume; after that the volume wins. A damaged file is moved aside as `<name>.bad-<time>` and never overwritten, so it can be repaired and copied back.

To restore the relay:

1. `dc stop relay`. A relay that crashed instead of stopping leaves its lock, so wait 15 seconds for the lock to go stale.
2. If the backup is only off the host, copy it back first: `docker run --rm -v crowdshield_relay-backups:/backups -v "$PWD/relay-backups":/b alpine cp -a /b/. /backups/`
3. `dc run --rm --no-deps relay node scripts/restore.js /backups/<folder> /data --venue <venue-id>`
4. `dc start relay`, then run the section 3 checks. Receipt counts start empty; they are not persisted.

Restore checks the whole backup before it changes anything. It refuses in these cases:
- a relay still holds `/data`
- the manifest is missing or of an unknown format
- a file is missing, extra, or does not match its checksum
- the backup is for another venue
- the backup is older than the state in `/data`. Add `--allow-older` only when you mean to go back; commands issued after the backup are lost, and their retries apply again.

A verified copy of the files it replaces stays in `/data/pre-restore-<time>/`. Allow disk space for both the old and staged checkpoints.

Restore holds the data lock for the whole run, so a relay cannot start in the middle. It saves both checkpoints and atomically writes `/data/restore-in-progress.json` before replacing any relay file. If the restore is interrupted (crash, power loss, I/O error), the relay refuses to start and names the fix. To recover:
- `dc run --rm --no-deps relay node scripts/restore.js --recover /data`
- Recovery installs the complete staged copy when it passes verification. If the staged copy is incomplete, recovery reinstalls the full previous checkpoint and removes any files introduced by the interrupted restore. If neither checkpoint passes verification, leave the relay stopped and restore from a known good off-host copy.
- If recovery reports a legacy marker, preserve the volume and recover on a copy with the image that wrote it before upgrading.
- Then `dc start relay`.

Restore never undoes security state. Sign-outs in `/data` are merged into the restored list. The current enrolled-screen sessions are kept, so a screen revoked after the backup stays revoked. After a rollback (`--allow-older`), rotate `CROWDSHIELD_SECRET` if you need every operator session issued since the backup to end.

Only one relay or restore can use a data folder. Each takes `relay.lock` exclusively at start; the relay refreshes it every 5 seconds. A second relay on the same folder exits with "Another relay or restore is using…". A stale lock is replaced only under a separate `relay.lock.takeover` guard, so two relays starting at once cannot both run. A relay that finds its lock taken by someone else stops.

Measured 2026-12-08 on a laptop SSD with a scratch deployment: a backup taken while drill commands were landing restored into a new, empty data folder. The restore itself took 48 ms. A healthy relay was serving the restored incident 135 ms after the restore began. No revisions were lost against the source at the moment it stopped. The data you can lose is everything after the last backup, so take backups before and after drills. The recovery time is dominated by `dc stop` and `dc start`, and by the 15 s lock wait after a crash.

## 5. Cameras

- **Enroll a phone or laptop**: open `/control-room/phone` while signed in. It gets its own token.
- **Rotate a token**: enroll the same camera id again. The old token stops working immediately.
- **Retire a CrowdVision camera** (`POST /api/v1/camera/remove`): it stops at once. The answer comes only after the removal is saved, in PostgreSQL or, while the database is down, in `CAMERA_INTENT_FILE` (the `crowdvision-state` volume), which is replayed when the database returns, across restarts too. `503` means it could not be saved anywhere: retry.
- **Stored samples**: CrowdVision keeps one sample per camera every few seconds, by design. Each has a key `camera:generation:frame`; a camera start or replacement is a new generation. A retry or a replay after restart never stores a sample twice, and an alert episode records the samples that opened and closed it. `/api/v1/health` → `observations` shows, per camera, frames processed in this generation, samples saved, and `lost`: samples it tried to store that a newer frame replaced before the database answered. Recorded files (`source_kind: file`) are stored but never open or close an alert.
- **Retention**: history is kept until the venue approves a period. Add `ANALYTICS_RETENTION_DAYS: "30"` (or the approved number) to the `crowdvision` environment in `deploy/compose.yaml` to delete samples, heatmap snapshots and closed alert episodes older than that, checked hourly. Open episodes are never deleted.
- **Incident history**: the console's *Incident history* lists current incidents, the last 50 replaced ones in full, and older ones from the audit log (marked *audit log only*). A timeline shows who raised, moved and cleared it, when, at which revision and venue config revision, and for each enrolled screen when it received, drew and showed each revision, whether it is online now, and whether it ever drew the incident. It survives a restart and a checkpoint restore (the archive is in the incident state file, screen receipts in `receipts-<venue>.json`). Anonymous phone counts are memory only. **Acknowledge** records that a named person has seen it and staff are responding; **Record manual escalation** records that the operator escalated it themselves: CrowdShield contacts nobody. Both name the incident revision the operator was looking at and are refused if it has moved on. The shared drill password can not act on a live incident. **Results** (top of each timeline) gives, per step (raise, each phase change, the all-clear): when it was sent and by whom; how many enrolled screens showed it, how long until all of them had, and which never did; how many open phones and browsers showed it (median and slowest); and how many push notifications the push services accepted. Enrolled-screen figures survive restarts; phone, browser and push figures cover the current relay run only. **Export (JSON)** includes the same results and needs the same sign-in and is itself recorded in the audit log; it holds operator names, screen ids and times, no credentials. Venue staff still need to agree what an acknowledgement commits them to and who receives an escalation.
- **CSV export** (`Crowd-density_Heatmap/ieee_csv_logger.py`): run it with `--auth <user>:<pass>` against `https://<site>/api/v1` (the release check does this through Caddy). Each row keeps four UTC times apart: `Captured_At`, `Processed_At`, `Exported_At` and `Location_Fix_At`. `People_Count` is empty, never 0, when there is no current reading; `Count_Status` says `ok` (a real count, zero included), `recording`, `stale` or why it is unavailable. `Location_Source` is `surveyed`, `browser_gps` (this camera's own fix, no older than `--max-fix-age`, 120 s), or `none_unavailable` / `none_stale` / `none_other_camera` with empty coordinates. An existing file with another header, or with a row that does not fit its header, stops the logger with exit 2 and is left untouched. New files are owner-only (600). `--retain-days N` deletes rows exported more than N days ago; set it to the venue's approved period and keep the file on storage with the same access rules. Who may read, keep and delete these files is the venue data owner's decision.
- **Approved camera installation**: the relay counts a reading as `live` only when it comes from the source the venue approved. `GET /api/v1/camera/list` shows each camera's `source_fingerprint` (a hash of the stream address without its password). Put it in the venue config as `telemetry.sourceFingerprint`, beside `cameraId` and the `coverage` (area name, capacity, and `partial: true` if the camera sees only part of that area). A different source under the same camera id is refused and screens say why. Without a fingerprint, counts show as **Unverified** to operators and drill screens and never reach live screens. Replacing or re-aiming the camera, or changing the field of view, is a new venue config revision: update the fingerprint or coverage and have it approved again. A partial view is shown as "at least N" and can raise WARNING or DANGER but never SAFE. Readings from a camera run that has since been restarted (an old `generation`) are refused. Detection that stops while frames still arrive shows as `inference_stalled`, separate from `capture_lost`.
- **CrowdVision readiness**: `/api/v1/health` is `ok` only when every enabled saved camera is `streaming` (a fresh frame captured and processed). `cameras` shows each one's state, and `camera_errors` shows why one could not start. A source missing at boot is retried every 10 s.
- **Remove a camera**: remove it in the control room (`POST /control-room/api/remove_camera`). This also revokes its token, so a sender that keeps uploading gets `401 revoked`. It stays out until an operator enrolls it again.
- **Inventory**: `GET /control-room/api/camera_tokens` shows each device, when it enrolled, and whether it is revoked or seeded.
- **Headless nodes**: they use `CAMERA_TOKENS`. A rotation or revocation saved in the token file always beats the seed after a restart.
- **Capture owner**: CrowdVision opens every physical camera. In Compose the control room has `PULL_CAMERAS=0`, so it refuses to open a device or stream itself and only takes frames pushed by enrolled nodes. Its views are evaluation views: the counts on `/control-room` are not the ones the relay uses. When it does pull (local development), it applies the same `ALLOWED_STREAM_HOSTS`. Its stream shows NO SIGNAL when frames stop and a DETECTION STALLED banner when frames arrive but nothing is counted; `/api/analytics` reports the same `state` per camera.
- **Network cameras**: their host must be in `ALLOWED_STREAM_HOSTS`. Passwords in stream URLs are kept out of logs and API responses.

## 5a. Web push

- **Turn it on**: `cd server && npx web-push generate-vapid-keys`, then set `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY` and `VAPID_SUBJECT` (a `mailto:` or `https://` contact) in `deploy/.env`. The relay refuses to start on a bad key; the deployment report flags a missing half. Keep the keys: new keys make every phone opt in again.
- **What a phone gets**: each raise, phase change and all-clear of its channel (`/display` → live, `/display?audience=drill` → drills), with the incident's approved title, headline and assembly area, marked DRILL for drills. A later step replaces the earlier notification. Tapping it opens `/display`. Pushes still queued after 15 minutes are dropped.
- **Delivery**: after each step the console receives `push-result` (sent, accepted by the push service, expired, failed) and the relay logs it. `/relay/health` → `push` shows how many phones opted in per channel. Expired phones (404/410 from the push service) are removed.
- **Data**: `push-subscriptions-<venue>.json` (0600, in the relay volume and its backups) holds each phone's push address and keys, its channel and opt-in time; nothing else. Turning it off on the phone removes it. Only Google, Apple, Mozilla and Microsoft push hosts are accepted, so a subscription can not make the relay call anything else.

## 6. Credential rotation

| Secret | How | Effect |
| --- | --- | --- |
| Operator password | Edit `OPERATOR_ACCOUNTS`, then `dc up -d relay` | Removed accounts lose their sessions at restart |
| `CROWDSHIELD_SECRET` | New value, then `dc up -d relay` | Every operator session ends; everyone signs in again |
| `TELEMETRY_KEY` | New value, then restart the relay and every pusher | Old key gets 401 |
| `CAMERA_ADMIN_HASH` | `caddy hash-password`, then `dc up -d caddy` | Proxy login for `/api` and `/control-room` changes |
| Billboard sessions | Dashboard → Digital Billboard → Re-enroll (new link) or Revoke | The old session is dropped at once; the screen shows "no longer enrolled" and keeps showing alerts on its channel as an uncounted screen |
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

### Upgrading from `985102e` (the first pilot build)

Checked 2026-12-08 on scratch data with real relay processes, in both directions.

1. End every incident and back up (section 4). A drill or live incident raised by the old build has no per-phase wording, so the new build refuses to move it to evacuate (`phase_message_missing`). Clearing it still works.
2. Add `messages.EARTHQUAKE.evacuate` and `messages.ALL_CLEAR` (and optionally `allClearSeconds`) to your venue file. The new build refuses to start without them and names the missing keys. Add `assemblyPointId` to each evacuate-phase message (each hazard, and `EARTHQUAKE.evacuate`). Drills fall back to the first step-free point without it; live readiness lists every one that is missing.
3. Change `MANAGED_DISPLAYS` from `id:key` to `id` or `id:drill`. The new build refuses the old form. After the upgrade, enroll each screen from the dashboard with its one-time link, because old keys no longer work.
4. Deploy, then run section 3.

Rollback to `985102e` on the same data works: the old build reads the new state and ignores `receipts-*`, `displays-*` and `relay.lock`. Its first commit rewrites the state file without the incident archive and staff actions (T11); restore the backup taken before the rollback when you roll forward again to get that history back. Put the old `MANAGED_DISPLAYS` keys back, and reload dashboards, because the old build does not understand the new command envelope.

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
- An outside review of the venue file and wording by the venue's safety officer.
