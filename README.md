# CrowdShield

CrowdShield is a single-venue crowd monitoring and incident communications system. An operator can review camera-derived crowd information, run a drill, change the instruction shown on attendee phones and billboards, and inspect what each enrolled screen reported. It was built for the La Trobe × Cisco Enclave hackathon.

![CrowdShield drill stage with the operator console, attendee phone, and enrolled billboard during an earthquake evacuation drill](docs/screenshots/demo-stage.webp)

*The running drill demo. The crowd is simulated. The console, attendee page, billboard, and relay are the same components used by the full stack.*

[Quick demo](#quick-demo) · [Docker setup](#docker-setup) · [Local development](#local-development) · [Workflows](#workflows) · [Architecture and stack](#architecture-and-stack) · [Configuration and APIs](#configuration-and-apis) · [Testing and operations](#testing-and-operations) · [Current limits](#current-limits)

## Quick demo

Use this path to try an incident without cameras, Python, or Docker. Install Git and Node.js 20 or later, with npm.

```bash
git clone https://github.com/parthpalav/Enclave-LaTrobexCisco.git
cd Enclave-LaTrobexCisco
npm ci
npm --prefix server ci
npm run demo
```

1. Open [localhost:5001/demo](http://localhost:5001/demo). Enter a name and the operator password printed in the terminal.
2. Wait for the **Digital Billboard** panel to show `stage-billboard` connected and enrolled. The dashboard, phone, and billboard on the stage are separate app views.
3. Wait for the simulated crowd to reach **DANGER**, usually within 90 seconds of starting the relay. Choose **Raise SOS**, select **Overcrowding**, and click **Start drill**. The phone and billboard switch to drill guidance while the count drains.
4. Click **End drill**. Both displays show the all-clear. Open **Incident history**, select the drill, and inspect **Results** or download **Export (JSON)**.

<details>
<summary>Play the 10-second drill recording</summary>

![Screen recording of an earthquake drill shifting from shelter to evacuation, all-clear, and incident results](docs/screenshots/drill-walkthrough.gif)

</details>

The launcher builds the interface, binds to loopback, and forces drills. The dashboard’s green **LIVE** badge reports the relay connection. It keeps its local settings and incident data in the git-ignored `.demo/` directory. Stop it with `Ctrl+C`. To start with a separate history and generated credentials, set `DEMO_DATA_DIR` to a new local directory. Use `PORT=5003 npm run demo` if port 5001 is occupied. For other devices, use the HTTPS setup below.

## Docker setup

Use Docker with the Compose plugin for cameras, persistent analytics, the control room, and an HTTPS origin for phones and billboards. The stack has six services. The first build downloads Python packages and model weights. The supplied images run on CPU by default.

### 1. Configure and start

Run these commands from the repository root.

```bash
cp deploy/.env.example deploy/.env
openssl rand -hex 32
openssl rand -hex 16
docker run --rm -it caddy:2-alpine caddy hash-password
```

Edit `deploy/.env`. Save the first random value as `CROWDSHIELD_SECRET`, the second as `POSTGRES_PASSWORD`, and the bcrypt output as `CAMERA_ADMIN_HASH` in single quotes. Set a separate `OPERATOR_PASSWORD` for the dashboard. The plaintext password entered into Caddy is for the camera and control-room login. The default username is `operator`.

For a workstation drill, leave `SITE_ADDRESS=localhost` and `LIVE_ALERTS=disabled`. To test enrolling a drill screen manually, set `MANAGED_DISPLAYS=practice-board:drill`. Add each approved network camera hostname or IP to `ALLOWED_STREAM_HOSTS` before adding its stream. Leave the VAPID keys empty for a first drill.

```bash
dc() { docker compose -f deploy/compose.yaml --env-file deploy/.env "$@"; }

# Optional preflight with Node.js installed on the host
node server/scripts/validate-deployment.js \
  --env deploy/.env --venue server/config/venue.json

dc config -q
dc up -d --build --wait --wait-timeout 600
dc ps
```

### 2. Open the app and check health

With `SITE_ADDRESS=localhost`, the starting point is [https://localhost](https://localhost). Caddy issues a local certificate for this hostname. Export the CA from your own Caddy container and use it for both health checks.

```bash
CADDY_CA="$(mktemp /tmp/crowdshield-ca.XXXXXX)"
dc exec -T caddy cat /data/caddy/pki/authorities/local/root.crt > "$CADDY_CA"
curl --fail --cacert "$CADDY_CA" https://localhost/relay/health
curl --fail --cacert "$CADDY_CA" --user operator https://localhost/api/v1/health
```

The first response should show `"healthy": true` and no pending audit writes. The second should show `"status": "ok"`. The camera API is protected by Caddy Basic Auth. The dashboard also asks for its separate operator login.

| Page or endpoint | Use |
| --- | --- |
| `/` or `/dashboard` | Operator sign-in, crowd heatmap, alerts, enrollments, and history |
| `/display` · `/display?audience=drill` | Public attendee display and the practice channel |
| `/billboard` · `/billboard?audience=drill` | Billboard display and the practice channel. Open the enrollment link on each managed screen. |
| `/control-room/` | Protected multi-camera evaluation dashboard, also opened from **Public Movement** |
| `/control-room/phone` · `/control-room/connect_camera` | Protected camera sender pages for a phone or laptop |
| `/relay/health` · `/relay/venue` | Relay readiness and the loaded venue |
| `/api/v1/health` | Protected CrowdVision readiness and observation counters |

### 3. Use other devices or stop the stack

For another device, use an HTTPS hostname that resolves to the host running Docker and is reachable from that device. A deployment with a public domain can use Caddy-managed TLS when DNS and the required ports reach Caddy. For a private deployment using Caddy’s local CA, install trust for that CA on the test devices. Open the dashboard at the same origin the phones and kiosks will use, since the links and QR code follow the dashboard origin by default.

Use `dc logs --tail 100 relay crowdvision control-room` to inspect startup. `dc down` stops the stack and keeps its named volumes. For a disposable test installation, `dc down -v` also deletes those volumes, including incident state, the analytics database, and certificates.

## Local development

Use Node.js 20+ and Python 3.11 to match the repository’s CI and Python images. These are Bash-style commands for a local development host. On Windows, Docker or WSL can run the shell commands as written. Native Python environments use `Scripts\Activate.ps1` in PowerShell.

### Install dependencies and weights

Run these commands from the repository root.

```bash
npm ci
npm --prefix server ci

python3.11 -m venv Crowd-density_Heatmap/backend/.venv
Crowd-density_Heatmap/backend/.venv/bin/python -m pip install \
  -r Crowd-density_Heatmap/backend/requirements.txt

python3.11 -m venv .venv
.venv/bin/python -m pip install -r requirements.txt

bash scripts/fetch_models.sh
bash scripts/fetch_models.sh "$PWD/Crowd-density_Heatmap/backend"
```

The model script downloads and verifies `yolov8s.pt`. Separate virtual environments keep the headless CrowdVision OpenCV package and the control room’s desktop OpenCV package apart. On CPU-only Linux, use the PyTorch CPU wheel index as the Dockerfiles do if you need to avoid CUDA packages.

### Start four local processes

Run each block in a different terminal, starting from the repository root. Use the Caddy setup for a shared network. The development proxies expose camera administration to whoever can reach them.

**CrowdVision on port 8000**

```bash
cd Crowd-density_Heatmap/backend
YOLO_MODEL=yolov8s.pt .venv/bin/python -m uvicorn app.main:app \
  --host 127.0.0.1 --port 8000
```

The local heatmap runs without PostgreSQL and Redis. For persisted analytics, camera restore, and caching, use the full Docker setup or configure `DATABASE_URL` and `REDIS_URL` for local instances through `Crowd-density_Heatmap/backend/.env`.

**Control room on port 5002**

```bash
mkdir -p .demo/control-room
PULL_CAMERAS=0 REQUIRE_CAMERA_TOKENS=1 \
CONTROL_ROOM_STATE_DIR="$PWD/.demo/control-room" \
CAMERA_TOKEN_FILE="$PWD/.demo/control-room/camera_tokens.json" \
.venv/bin/python src/dashboard_server.py --host 127.0.0.1 --port 5002
```

This mirrors the Docker capture ownership model. The control room accepts enrolled uploads. CrowdVision opens the primary camera sources.

**Relay on port 5001**

```bash
cd server
HOST=127.0.0.1 PORT=5001 LIVE_ALERTS=disabled \
OPERATOR_PASSWORD='replace-with-a-local-drill-password' \
CROWDSHIELD_SECRET="$(openssl rand -hex 32)" \
CROWDVISION_URL=http://127.0.0.1:8000/api/v1 CROWD_CAMERA_ID=cam-1 npm start
```

Reuse the same locally stored `CROWDSHIELD_SECRET` across launches if you need operator sessions to survive a restart. To work on the incident UI using a simulated crowd, omit `CROWDVISION_URL` and set `SIMULATE_CROWD=1`.

**React dashboard on port 5173**

```bash
npm run dev -- --host 127.0.0.1
```

Open [localhost:5173](http://localhost:5173). Vite proxies `/relay`, `/socket.io`, `/api`, and `/control-room` so browser traffic goes through one origin. Check the services directly.

```bash
curl --fail http://localhost:5001/relay/health
curl --fail http://localhost:8000/api/v1/health
curl --fail http://localhost:5002/api/analytics
```

### Standalone CrowdVision UI and desktop runner

For CrowdVision-only development, run its secondary Vite UI on a different port while the FastAPI engine is running. It includes camera-scoped browser geolocation for the CSV workflow.

```bash
npm --prefix Crowd-density_Heatmap/frontend ci
npm --prefix Crowd-density_Heatmap/frontend run dev -- --host 127.0.0.1 --port 5174
```

Open [localhost:5174](http://localhost:5174). The subproject also has a separate [development Docker stack](Crowd-density_Heatmap/docker/docker-compose.yml) and [setup guide](Crowd-density_Heatmap/README.md).

For an offline evaluation of the control-room pipeline, use a local clip or pass `--webcam` for camera index 0. Add `--no-gui --max-frames 30` for a short terminal-only run.

```bash
.venv/bin/python src/main.py --source data/sample_crowd.mp4 --backend farneback
```

## Workflows

### Run an incident drill

1. Sign in, open a separate window at `/display?audience=drill`, and open a drill billboard. To test a managed device, complete the enrollment workflow below first.
2. Choose **Raise SOS** and select **Overcrowding**, **Earthquake**, **Fire**, or **General**. Review the mode and choose **Start drill**. The relay saves the command, audits the actor, and sends the resulting incident revision to practice screens.
3. Earthquake starts with shelter guidance. When the facilitator advances the scenario, choose **Shaking stopped: send routes**. The relay publishes the next revision with the venue’s evacuation wording, assembly point, and step-free alternative where configured.
4. Choose **End drill**. Connected practice displays show the all-clear until the relay’s deadline, then return to idle. A display that loses its connection reports that it is offline.
5. Open **Incident history** and select the incident. **Results** shows each step, which enrolled screens drew it, observed browser receipts, and any acceptance reported by a push provider. Use **Acknowledge** for a staff response, **Record manual escalation** to log a referral the operator already made, and **Export (JSON)** for the incident record.

![Incident timeline and results for raise, evacuate, and all-clear, with the practice attendee page showing all-clear](docs/screenshots/drill-results.webp)

*The running app recorded all three revisions for its enrolled stage billboard. Timings come from this local drill and measure software receipts.*

The console can speak guidance using the browser’s speech engine. **Disaster Detection → Earthquake** opens SEISMOS, a simulated seismic exercise that can trigger a drill. The **Flood** option is a placeholder. During evacuation, attendees can open a Google Maps route to the assembly point. The configured help number and nearby-hospital lookup appear only in the live flow.

### Enroll a billboard and share the attendee page

1. Put the billboard ID into `MANAGED_DISPLAYS`. Use `practice-board:drill` for a practice device, then recreate the relay with the updated environment. The one-command demo sets up `stage-billboard` automatically.
2. In the console, go to **Digital Billboard**, select **Enroll** for the ID, and open the one-time link in the target screen’s own browser profile within ten minutes. The billboard exchanges the link for an enrollment session and joins its assigned channel.
3. Confirm it appears as enrolled and connected before raising a drill. Re-enrollment invalidates the earlier session. **Revoke** removes the current enrollment. Each incident saves the roster as it stood when raised.
4. Open the dashboard at the shared HTTPS origin before displaying its QR code to attendees. The public QR code opens `/display`. For practice, share `/display?audience=drill` explicitly.

The console distinguishes a screen the relay knows is offline from a screen missing a render receipt. Enrolled-screen evidence survives a restart for retained incident revisions. Anonymous attendee tallies and push acceptance counts are held in memory for the current relay run. A received, rendered, or visible receipt describes an app event. Use the staff acknowledgement for a recorded human action.

### Add a CrowdVision source

1. Sign in to the operator dashboard and, on Docker, authenticate to Caddy when prompted for the camera panel.
2. Open **Controls** in **Crowd Density & Spatial Heatmap**. Enter camera ID `cam-1`, a name, and an input. The default relay polls `cam-1`.
3. Choose **Add & Start Stream**. Select the registered camera and switch among **Heatmap**, **Raw Feed**, and **Split View**. Restore starts saved cameras when the database is available. To retire a stream, use **Remove Camera** in the camera list.
4. Check the recorded/live source label, count, and frame freshness. The heatmap, raw preview, and count for a processed observation share a frame key.

| Input | Source field | Notes |
| --- | --- | --- |
| Bundled recording | `/app/data/sample_crowd.mp4` in Docker, or `sample_crowd.mp4` in native development | The shipped clip uses synthetic circles. Its purpose is to exercise the processing path and a zero count is expected. |
| Your recorded clip | `/app/data/your-clip.mp4` in Docker | Place an authorized clip under the repository’s `data/` directory. The deployed engine mounts it read-only. Native paths must be inside an approved media root. |
| Network camera | A supported RTSP, RTSPS, HTTP, HTTPS, or RTMP stream URL | Register its host in the allowlist. Keep credentials out of commands and examples you share. |
| Host webcam | `0` or another device index | Run CrowdVision natively or give a Linux container explicit access to the video device. Docker Desktop does not automatically provide the host webcam. |

The same registration is available through the native local API.

```bash
curl --fail http://localhost:8000/api/v1/camera/add \
  --header 'Content-Type: application/json' \
  --data '{"camera_id":"cam-1","name":"Sample recording","source":"sample_crowd.mp4"}'
```

Recorded files are labelled and excluded from live public crowd counts and live analytics episodes. A physical installation uses `source_fingerprint` from `GET /api/v1/camera/list`, saved as `telemetry.sourceFingerprint` in the venue file. Set the approved camera ID, named area, capacity, and whether the coverage is partial. Reverify the configuration when the camera source or field of view changes.

![CrowdVision density heatmap and detected headcount for a registered recording](docs/screenshots/crowdvision-heatmap.webp)

*The Docker stack processed a loop of the Ultralytics package’s sample image. The screenshot uses the abstract heatmap view. The displayed count is a fixture result.* [Ultralytics sample image reference](https://docs.ultralytics.com/modes/predict/)

### Connect a phone or laptop camera to the control room

1. On a trusted HTTPS origin, open `/control-room/phone` or `/control-room/connect_camera` and authenticate. Give the device a stable camera ID.
2. Choose **Start Streaming** and grant camera permission. The page enrolls the ID for an upload token and starts sending JPEG frames, with an accepted-frame count shown on the sender.
3. Open **Public Movement** from the operator console or go to `/control-room/`. Check that the camera appears, that its frames stay fresh, and that its slot is mapped to the intended area. The control room supports up to four camera slots.
4. Stop the sender when finished. To retire a camera, remove it in the control room. The previous token stops working and the sender must explicitly enroll again.

![Control-room evaluation dashboard with an enrolled camera feed, a digital twin minimap, and forecast panels](docs/screenshots/control-room.webp)

*The evaluation dashboard received frames from Chromium’s test camera through the same phone-upload workflow. The control room uses these frames for its own evaluation metrics.* [View the phone sender](docs/screenshots/phone-camera.webp).

A headless node runs `src/camera_node.py` with the enrolled camera ID and its upload token. The node accepts a camera index or video path. Obtain a token through the protected `POST /control-room/api/enroll` route or the fixed-token configuration, and make it available as `CAMERA_TOKEN`.

```bash
.venv/bin/python src/camera_node.py \
  --server https://your-venue.example/control-room \
  --id practice-camera --source 0 --fps 10
```

For a private TLS deployment, point `REQUESTS_CA_BUNDLE` at the local CA file when running the headless sender. In Compose, CrowdVision owns physical-camera capture and the control room takes enrolled pushes. Slot assignments, camera tokens, and calibrations persist on the control-room volume. The risk score, cross-camera merge, and 30/60/120-second forecasts are for evaluation.

### Try Web Push on the practice channel

For the built-in demo, open `/display?audience=drill` on localhost in a compatible browser. The demo generates its own local VAPID credentials. To generate them for Docker, run the key generator in the running relay.

```bash
dc exec -T relay node_modules/.bin/web-push generate-vapid-keys
```

Set `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`, and `VAPID_SUBJECT` in `deploy/.env`, then run `dc up -d relay`. The subject is a `mailto:` or HTTPS contact. On the practice display, choose **Alert me even when this page is closed**, allow browser notifications, close the page, and raise a drill. The provider requires internet access and the browser needs localhost or a trusted HTTPS origin. On supported iPhones and iPads, open the app from the Home Screen after adding it there. Keep a separate browser profile for practice notifications when rehearsing. The current client stores one audience per browser subscription. Check **Results** and the push counts in `/relay/health`. Provider acceptance records handoff to the provider. Device display and a person seeing the alert need separate verification.

### Export crowd observations

The protected incident JSON and the camera CSV are separate exports. Use the logger against CrowdVision for a camera reading.

```bash
python3 Crowd-density_Heatmap/ieee_csv_logger.py \
  --api-url http://localhost:8000/api/v1 --camera-id cam-1 \
  --location "Training entrance" --lat -37.72 --lon 145.05 \
  --output Crowd-density_Heatmap/ieee_drill.csv --run-once
```

For Docker, switch to the HTTPS API origin and supply camera Basic Auth using `CROWDVISION_AUTH` or `--auth`. If Caddy uses a local CA, set `SSL_CERT_FILE` to the exported certificate for this command. The CLI supports surveyed coordinates or a recent camera-scoped browser GPS fix through `--location-source gps`. A missing reading produces an empty count with a reason. A confirmed zero stays zero. Capture, processing, export, and location-fix times occupy separate UTC columns. Optional serial output uses `--serial-port` and `--baudrate`. Use `--retain-days` according to the venue’s approved export policy.

## Architecture and stack

```mermaid
flowchart LR
    Operator["Operator console"] <-->|"Commands and receipts"| Relay["Express and Socket.IO relay"]
    Relay -->|"Incident revisions and all-clear"| Displays["Attendee pages and billboards"]
    Relay -->|"Opt-in notifications"| Push["Browser push services"]
    Relay --> State[("Incident state and audit on disk")]
    Sources["CCTV, webcams, recorded files"] --> Vision["CrowdVision FastAPI"]
    Vision -->|"Heatmap and analytics stream"| Operator
    Vision -->|"Approved camera reading"| Relay
    Vision --> Store[("PostgreSQL and Redis")]
    Nodes["Enrolled phone and laptop senders"] -->|"JPEG frames"| Control["Flask control room"]
    Control -->|"Evaluation view"| Operator
```

In Docker, Caddy presents these surfaces under one HTTPS origin. The relay serves the built React app and owns the incident state. CrowdVision processes camera frames and publishes advisory counts. The control room consumes enrolled camera uploads in its separate evaluation pipeline.

| Layer | Technologies and responsibility |
| --- | --- |
| Web interface | React 19, TypeScript 5, Vite 6, Tailwind CSS 4, React Router, Lucide, QR codes, Google Maps links, and the browser Web Speech API |
| Relay | Node.js 20 in CI and Docker, Express 4, Socket.IO 4, revocable signed operator sessions, durable JSON incident state, and JSONL audit |
| CrowdVision | Python 3.11, FastAPI, Uvicorn, Ultralytics YOLOv8s, ByteTrack, OpenCV, NumPy/SciPy, Gaussian density maps, WebSocket frames, and MJPEG |
| Control room | Flask, YOLO and ByteTrack, optical flow (RAFT-small or Farnebäck), per-camera homography, floor-plan rendering, and short-horizon forecasts |
| Persistence | PostgreSQL 16 through async SQLAlchemy and Alembic, Redis 7 for cached analytics, and local or Docker volumes for relay checkpoints and device state |
| Background notifications | Browser Push API and service worker, VAPID, and the Node `web-push` package |
| Deployment and checks | Docker Compose, Caddy 2, npm lockfiles, ESLint, Ruff, Node test runner, pytest, Playwright, and GitHub Actions |

### Repository map

```text
src/                         React dashboard and display routes, plus Python control room
  components/                Operator controls, alerts, timeline, and camera panel
  pages/                     Dashboard, attendee display, billboard, and demo stage
  dashboard_server.py        Flask control room and camera upload endpoints
  camera_node.py              Headless camera sender
  main.py                     Offline video evaluation runner
server/                      Node relay, incident ledger, receipts, Web Push, and relay tests
  config/venue.json          Example venue, messages, routes, and telemetry coverage
Crowd-density_Heatmap/       FastAPI vision engine, secondary UI, and CSV logger
deploy/                      Docker Compose, Caddy routing, and environment template
data/                        Sample recording, floor-plan camera slots, and calibration seeds
e2e/                         Playwright tests and the container restore drill
scripts/                     Model fetch and full-stack release check
docs/                        Operations runbook, development notes, and screenshots
```

## Configuration and APIs

| Settings | Where they apply |
| --- | --- |
| `OPERATOR_PASSWORD`, `OPERATOR_ACCOUNTS`, `CROWDSHIELD_SECRET` | Relay sign-in and session signing. Named operators are configured as `name:password,name:password` and are required for live commands. |
| `LIVE_ALERTS`, `VENUE_CONFIG`, `MANAGED_DISPLAYS` | Relay mode, venue revision, and screen roster. Compose uses the packaged venue unless you mount your approved file at `/app/config/venue.json`. |
| `CROWDVISION_URL`, `CROWD_CAMERA_ID`, `TELEMETRY_KEY`, `SIMULATE_CROWD` | The relay polls CrowdVision, accepts authenticated push telemetry when polling and simulation are off, or reads the built-in simulation. |
| `SITE_ADDRESS`, `CAMERA_ADMIN_USER`, `CAMERA_ADMIN_HASH` | Caddy origin, TLS, and protected camera routes. |
| `YOLO_DEVICE`, `YOLO_MODEL`, `ALLOWED_STREAM_HOSTS`, `MEDIA_ROOTS` | CrowdVision inference and allowable camera sources. The shipped image includes pinned CPU-ready weights. |
| `DATABASE_URL`, `REDIS_URL`, `REQUIRE_DATABASE`, `ANALYTICS_RETENTION_DAYS` | CrowdVision storage and readiness. Set retention after choosing the venue’s policy. |
| `config.yaml`, `CONTROL_ROOM_STATE_DIR`, `PULL_CAMERAS`, `CAMERA_TOKENS` | Flask control-room tuning, capture mode, and persisted evaluation state. |
| `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`, `VAPID_SUBJECT` | Optional Web Push. Save the key pair across deploys to preserve browser subscriptions. |
| `VITE_PUBLIC_URL`, `VITE_RELAY_URL`, `VITE_SOCKET_URL`, `VITE_CONTROL_ROOM_URL` | Dashboard build-time overrides. The default setup uses the same origin. |

The venue file holds the site name, help contact, capacity, approved camera and coverage, per-hazard guidance, assembly points, and all-clear duration. Evacuation messages use `assemblyPointId` to freeze directions for a revision. The packaged example stays drill-only. Run the deployment validator on your real venue file and the environment together before a staged venue drill.

### HTTP and Socket.IO entry points

| Service | Entry points |
| --- | --- |
| Relay health and sign-in | `GET /relay/health`, `GET /relay/venue`, `POST /relay/auth/login`, `GET /relay/auth/session`, `POST /relay/auth/logout` |
| Relay history and screens | `GET /relay/incidents/history`, `GET /relay/incidents/:id/timeline`, `GET /relay/incidents/:id/export`, `POST /relay/incidents/:id/staff-actions`, `POST /relay/displays/:id/enrollment`, `POST /relay/displays/:id/revoke` |
| Relay integrations | `POST /relay/telemetry` with `X-Telemetry-Key`, `GET /relay/push/key`, `POST /relay/push/subscriptions`, `POST /relay/push/unsubscribe` |
| CrowdVision | `/api/v1/health`, `/api/v1/camera/add`, `/api/v1/camera/remove`, `/api/v1/camera/list`, `/api/v1/analytics/current?camera_id=cam-1&fresh=true`, analytics history and alerts, the location API, and `/api/v1/heatmap/latest` |
| CrowdVision streams | WebSocket `/api/v1/stream/live?camera_id=cam-1` and MJPEG `/api/v1/stream/mjpeg?camera_id=cam-1&kind=overlay` |
| Control room | `/control-room/api/enroll`, `/control-room/api/stream_upload`, `/control-room/api/heartbeat`, `/control-room/api/analytics`, `/control-room/api/remove_camera`, and `/control-room/video_feed/:camera_id` through Caddy |

Protected operator HTTP routes use a bearer token from the relay login. The Caddy camera surface uses Basic Auth. Camera uploads and heartbeats use the token for the selected device, sent in `X-Camera-Token`.

Socket.IO operators send `incident:raise`, `incident:phase`, or `incident:clear` with protocol version `v: 1`, a request ID, and relay-clock issue time. The relay acknowledges a saved state change and publishes incident revisions. Displays join an audience, receive an incident snapshot on connect, and send `incident:receipt` events for received, rendered, and visible stages. A retried command has the same result and does not fan out again. See the [relay protocol](server/README.md), [CrowdVision API](Crowd-density_Heatmap/docs/API.md), and local [FastAPI Swagger UI](http://localhost:8000/docs) when the native engine is running.

## Testing and operations

### Run the checks

Install the dependencies above, then run the checks.

```bash
npm run lint
npm run build
npm --prefix server test
npm --prefix Crowd-density_Heatmap/frontend ci
npm --prefix Crowd-density_Heatmap/frontend run build

.venv/bin/python -m pip install pytest
.venv/bin/python -m pytest -q tests

(
  cd Crowd-density_Heatmap/backend
  .venv/bin/python -m pip install pytest pytest-asyncio ruff
  .venv/bin/python -m ruff check app
  REQUIRE_YOLO_TESTS=1 .venv/bin/python -m pytest -q
)
```

The CrowdVision PostgreSQL integration cases use `TEST_POSTGRES=1` with a disposable PostgreSQL database named by `DATABASE_URL`. The relay includes a loopback fan-out benchmark, available with `npm --prefix server run loadtest -- --displays 1000 --rounds 5`.

For the six-service release check, install the Playwright browsers and run from the repository root.

```bash
(cd e2e && npm ci && npx playwright install chromium firefox webkit)
bash scripts/release-check.sh
```

On Linux, use `npx playwright install --with-deps chromium firefox webkit` to install browser system libraries when needed. The script creates a disposable stack on loopback, forces drill mode, and writes `release-evidence/`. It verifies the HTTPS routes, browser drill and history flows, CSV authorization, persistence across container replacement, and crash recovery during restore. Use `PLAYWRIGHT_ARGS="--project chromium"` for a focused run. Change `CI_HTTPS_PORT` if 8443 is occupied. GitHub Actions runs the release check, builds, and test suites on pushes to `main` and on pull requests. [Verified release check for the screenshot baseline](https://github.com/parthpalav/Enclave-LaTrobexCisco/actions/runs/48151260919)

### Back up and recover

- **Relay.** Run `dc exec relay node scripts/backup.js /data /backups` for a verified checkpoint. Copy backups off the host. For a restore, stop the relay, use the checked restore command, and verify the audit, active state, and screen enrollments before reopening the site.
- **CrowdVision.** Back up PostgreSQL and protect the camera intent state. Retire a source using the API or camera controls so its removal persists.
- **Control room.** Save the volume containing the camera tokens, slot assignments, and calibration files. Keep venue configuration and approved credentials with the deployment’s recovery materials under appropriate access control.
- **Venue rollout.** Record a real drill using the intended configuration and devices. Verify routing and accessibility, missing screens, connectivity loss, restart, recovery, and who has authority to take each action. The [operations runbook](docs/OPERATIONS.md) contains the restore and rollback procedures and the drill record.

### Troubleshooting

| Symptom | What to check |
| --- | --- |
| Demo fails to build or start | Run `npm ci` at the root and in `server/`, and check whether port 5001 is already occupied. |
| The dashboard signs in but the heatmap shows disconnected | Check engine health, camera Basic Auth, and the bridge from Vite or Caddy to CrowdVision. The one-command demo skips the heatmap engine. |
| The clip cannot be opened | Use a path visible to the backend. Docker mounts the repository’s `data/` at `/app/data`. Network inputs must match the configured allowlist when one is set. |
| The heatmap runs and counts zero | The included clip uses circles. Try an authorized recording containing people or a permitted camera. Check that capture and inference are both fresh. |
| Phone camera permission fails | Use an HTTPS origin trusted by that device or use localhost for a local browser test. Verify that the target URL is reachable and that camera permission is granted. |
| The billboard shows the drill but is missing from Results | Verify enrollment on that browser, the drill roster, and the connection before raising. Reload the stage and recheck enrollment if its first attempt failed. |
| Push opt-in is unavailable | Check the secure origin, browser support, VAPID configuration, permission, internet access, and the Home Screen requirement on supported Apple devices. |
| Health reports a degraded service | Inspect the relevant service logs, camera freshness, and database readiness. For an interrupted restore use the runbook’s recovery procedure. |

## Current limits

The local demo and Docker setup both support the drill workflow. Live operation needs an approved venue configuration and a field rehearsal on the actual network, cameras, managed screens, and supported phones. The documented screenshots use a simulated crowd, an inference fixture, and a test camera source.

- Keep live alert activation off until the venue signs off. The bundled routes and wording are example inputs. Use the venue’s established emergency communications during a pilot.
- Treat crowd estimates, fusion, motion risk, and forecasts as advisory. One approved camera feeds the venue’s relay reading. The current operator badge can show SAFE for an unverified camera even though the public display masks it.
- Keep Web Push in the practice channel while testing ordering, expiry, and audience changes. A delayed notification can bring back old instructions after dismissal of a newer one. Opening a different audience can change a saved subscription. Verify both iOS and Android handsets before putting phone push in a live pilot.
- Automated SMS and voice delivery, authoritative earthquake and flood feeds, and PA or building-system integrations are outside the current feature set. The dashboard speech is local to the operator’s browser. SEISMOS is a simulator.
- Define the venue data retention policy and rehearse off-host recovery with the intended infrastructure. The release check uses disposable local volumes and fixture data.

The [operations runbook](docs/OPERATIONS.md), [release progress](docs/PROGRESS.md), [CrowdVision internals](Crowd-density_Heatmap/docs/README.md), and [CrowdVision subproject license](Crowd-density_Heatmap/LICENSE) provide the supporting details.
