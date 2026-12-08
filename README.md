# CrowdShield

**Real-time crowd safety monitoring and emergency broadcasting for events and public spaces.**

CrowdShield watches a venue through ordinary cameras (CCTV, laptop webcams, phones, or recorded video), counts the people in view with a YOLO neural network, turns that into a live crowd-density heatmap, forecasts how the crowd will grow, and flags stampede risk. When something goes wrong, an operator can push an emergency alert to every phone and digital billboard connected to the event with one click. Alerts start as drills; live alerts are switched on per venue. An earthquake early-warning simulation can start a drill on its own.

Built for the **La Trobe x Cisco Enclave** hackathon.

![CrowdShield admin dashboard with live crowd heatmap](docs/screenshots/01-dashboard.png)

---

## Table of contents

1. [What it does](#what-it-does)
2. [How it works (architecture)](#how-it-works-architecture)
3. [Repository layout](#repository-layout)
4. [Prerequisites](#prerequisites)
5. [Installation](#installation)
6. [Running the project](#running-the-project)
7. [Feeding it video](#feeding-it-video)
8. [Feature walkthrough with screenshots](#feature-walkthrough-with-screenshots)
9. [Configuration](#configuration)
10. [APIs and real-time events](#apis-and-real-time-events)
11. [Running the tests](#running-the-tests)
12. [Troubleshooting](#troubleshooting)
13. [Known limitations](#known-limitations)
14. [Tech stack](#tech-stack)

---

## What it does

| Capability | Where you see it |
| --- | --- |
| Live people detection and tracking (YOLO + ByteTrack) on any camera or video file | Admin dashboard heatmap panel, Flask control room |
| Smooth Gaussian crowd-density heatmap, with raw / heatmap / split views | Admin dashboard |
| Crowd level classification: `low`, `moderate`, `crowded`, `overcrowded` | Heatmap panel badges |
| Multi-camera "digital twin" control room (up to 4 cameras), with cross-camera de-duplication of people | Flask control room (port 5002) and the **Public Movement** view |
| Headcount forecasts 30 s, 60 s and 120 s ahead, and a stampede risk score | Flask control room |
| Confirmed **alert broadcast** (drill or live) to every connected phone and billboard, with delivery receipts | Admin dashboard **Raise SOS** button |
| Attendee phone page (join by QR code): calm "you are safe" screen that switches to evacuation instructions, Google Maps directions and nearest hospital lookup | `/display` |
| Roadside digital billboard: cycles adverts, takes over the screen in an emergency | `/billboard` |
| Earthquake early-warning simulation (SEISMOS) that starts an earthquake drill | **Disaster Detection → Earthquake** |
| Spoken voice announcement on the admin console during an emergency | Admin dashboard |
| Phones and spare laptops can be used as extra cameras from the browser | `http://<host>:5002/phone`, `/connect_camera` |
| CSV logging of people counts with GPS location | `Crowd-density_Heatmap/ieee_csv_logger.py` |

---

## How it works (architecture)

CrowdShield is four small services that run side by side on one laptop and talk over the local network.

```mermaid
flowchart LR
    subgraph Cameras
        V[Video file / RTSP / webcam]
        PH[Phone browser /phone]
        LP[Laptop camera_node.py]
    end

    subgraph "Port 8000 - CrowdVision heatmap engine (FastAPI)"
        HM[YOLOv11 + ByteTrack<br/>Gaussian KDE heatmap]
    end

    subgraph "Port 5002 - Digital twin control room (Flask)"
        DT[YOLOv8 + optical flow<br/>risk + 30/60/120 s forecast<br/>multi-camera fusion]
    end

    subgraph "Port 5001 - Central server (Node + Socket.IO)"
        SIO[Device registry<br/>crowd status<br/>incident store]
    end

    subgraph "Port 5173 - CrowdShield web app (React + Vite)"
        ADM[Admin dashboard /]
        ATT[Attendee phone /display]
        BB[Billboard /billboard]
        EEW[SEISMOS /eew.html]
    end

    V --> HM
    V --> DT
    PH -- JPEG frames --> DT
    LP -- JPEG frames --> DT
    HM -- REST + WebSocket frames --> ADM
    DT -- iframe + /api/analytics --> ADM
    ADM -- incident:raise / incident:clear --> SIO
    SIO -- incident / incident-snapshot --> ATT
    SIO -- incident / incident-snapshot --> BB
    SIO -- crowd + device counts --> ADM
    EEW -- postMessage EEW_FLAG_E --> ADM
```

| Service | Port | Folder | Job |
| --- | --- | --- | --- |
| **CrowdShield web app** | `5173` | `src/` (TypeScript), `public/`, `index.html` | The admin dashboard, attendee phone screen and billboard. Vite proxies `/api` to port 8000. |
| **Central server** | `5001` | `server/` | Node.js + Socket.IO. Signs in operators, saves each incident to disk before sending it, tracks which screens received it, and reports the crowd level from one CrowdVision camera. |
| **Digital twin control room** | `5002` | `src/*.py` | Flask. Runs the full per-camera pipeline (detection, tracking, optical flow, divergence risk, advection forecast, digital twin) for up to four cameras and fuses them into one global headcount. |
| **CrowdVision heatmap engine** | `8000` | `Crowd-density_Heatmap/backend/` | FastAPI. Detects people and renders the density heatmap shown on the admin dashboard. Swagger docs at `/docs`. Postgres and Redis are optional. |

### The vision pipeline, step by step

**Heatmap engine (port 8000):** read a frame, run YOLO (person class only), track each person with ByteTrack, place a Gaussian "glow" on every person, sum the glows into a density map, colour it (blue for sparse, red for dense) and stream it to the browser over a WebSocket. The engine computes a density score, peak density, movement index and a crowd level from the people count.

**Control room (port 5002)**, implemented in `src/pipeline.py`:

1. `detect_track.py`: YOLOv8 detection and ByteTrack tracking, plus a colour fingerprint per person for cross-camera re-identification.
2. `optical_flow.py`: dense motion field (RAFT-small, or OpenCV Farneback as a fallback).
3. `risk_signals.py`: stampede risk. Normal walking scores zero. Risk rises only when several people converge inward at high local density.
4. `prediction.py`: counts people entering and leaving the frame, then projects the headcount 30, 60 and 120 seconds ahead: `N(T) = max(0, N_now + (R_in − R_out) · T)`.
5. `digital_twin.py` and `homography.py`: map each person from camera pixels onto a top-down floor plan (calibrations in `data/camera_calibrations.json`).
6. `multi_camera_manager.py`: runs one worker thread per camera, assigns each camera a quarter of the floor plan (`data/cctv_device_slots.json`), removes duplicate people seen by overlapping cameras, and raises `STAMPEDE_A` alerts.

### Architecture diagrams

GitHub renders the diagrams below directly from their Mermaid source.

#### Deployment and network topology

Every service runs on one host laptop. Phones, billboards and extra laptops join over the same Wi-Fi network. Internet access is needed only for map lookups and for downloading YOLO weights on first run.

```mermaid
flowchart TB
    subgraph LAN["Venue Wi-Fi / LAN"]
        subgraph HOST["Host laptop"]
            VITE["Vite dev server :5173<br/>React app + /api proxy"]
            NODE["Node + Socket.IO :5001"]
            FLASK["Flask control room :5002"]
            FAST["FastAPI heatmap engine :8000"]
            FILES[("config.yaml<br/>data/*.json<br/>*.pt weights")]
            VITE -- "/api/* proxy" --> FAST
            FLASK --- FILES
            FAST --- FILES
        end
        OP["Operator browser<br/>admin dashboard"]
        PHONE["Attendee phones<br/>/display"]
        LED["Billboard screens<br/>/billboard"]
        CAMPH["Phone as camera<br/>:5002/phone"]
        CAMLP["Second laptop<br/>camera_node.py or /connect_camera"]
        CCTV["IP / RTSP CCTV"]
    end

    subgraph OPT["Optional"]
        PG[("PostgreSQL")]
        RD[("Redis")]
    end

    subgraph NET["Internet"]
        OSM["OpenStreetMap<br/>Overpass + Nominatim"]
        GMAPS["Google Maps directions"]
        ULT["Ultralytics weight download"]
    end

    OP --> VITE
    PHONE --> VITE
    LED --> VITE
    OP <-. "Socket.IO" .-> NODE
    PHONE <-. "Socket.IO" .-> NODE
    LED <-. "Socket.IO" .-> NODE
    OP -- "iframe + /api/analytics" --> FLASK
    CAMPH -- "POST /api/stream_upload" --> FLASK
    CAMLP -- "POST /api/stream_upload" --> FLASK
    CCTV --> FAST
    CCTV --> FLASK
    FAST -.-> PG
    FAST -.-> RD
    PHONE -.-> OSM
    PHONE -.-> GMAPS
    FAST -. "first run" .-> ULT
```

#### Heatmap engine internals (port 8000)

Each camera gets its own `CameraPipeline` thread (`app/services/stream_service.py`). The thread keeps only the latest frame and analytics in memory. The async API layer reads them from there, so slow clients never stall inference.

```mermaid
flowchart LR
    SRC["Source<br/>file, RTSP, HTTP, webcam index"] --> CAP["cv2.VideoCapture<br/>resize to 1280x720"]

    subgraph THREAD["CameraPipeline thread, one per camera"]
        CAP --> DET["YoloDetector.track<br/>YOLOv11, person class only"]
        DET --> TRK["ByteTrack IDs"]
        TRK --> MOV["MovementTracker<br/>speed per track"]
        TRK --> DEN["DensityEstimator<br/>Gaussian KDE"]
        DEN --> ANA["AnalyticsComputer<br/>count, density score,<br/>crowd level, crowded zones"]
        MOV --> ANA
        DEN --> HMG["HeatmapGenerator<br/>colormap + alpha blend"]
        HMG --> ENC["encode_jpeg<br/>overlay + raw"]
        ENC --> LATEST[["Latest frame + analytics<br/>held under a lock"]]
        ANA --> LATEST
    end

    subgraph API["FastAPI routers /api/v1"]
        LATEST --> WS["WS /stream/live"]
        LATEST --> MJ["GET /stream/mjpeg"]
        LATEST --> HL["GET /heatmap/latest"]
        LATEST --> AC["GET /analytics/current"]
    end

    LATEST --> PL["persistence_loop"]
    PL -. "save_analytics" .-> PG[("PostgreSQL, optional")]
    PL -. "maybe_raise_alert" .-> AL["GET /analytics/alerts"]
    PL -. "cache" .-> RD[("Redis, optional")]

    WS --> DASH["HeatmapPanel<br/>useHeatmapStream"]
    MJ -. "fallback" .-> DASH
```

#### Control room pipeline and multi-camera fusion (port 5002)

`CrowdFlowPipeline.process_frame` (`src/pipeline.py`) runs the stages below on every frame of every camera. `MultiCameraManager.get_global_analytics` then merges all cameras into one picture of the venue.

```mermaid
flowchart TB
    subgraph INGEST["Frame sources"]
        PUSH["POST /api/stream_upload<br/>phone, laptop, camera_node.py"]
        PULL["POST /api/add_camera<br/>webcam, RTSP, HTTP MJPEG"]
    end

    PUSH --> SLOT{"Slot free in<br/>cctv_device_slots.json?<br/>max 4"}
    SLOT -- "no" --> REJ["Rejected"]
    SLOT -- "yes" --> WK
    PULL --> WK

    subgraph WK["CameraWorker thread"]
        direction TB
        S1["Step 1: detect_track.py<br/>YOLOv8 + ByteTrack<br/>+ HSV appearance fingerprint"]
        S2["Step 2: optical_flow.py<br/>RAFT-small or Farneback<br/>20x20 flow grid"]
        S3["Step 3: risk_signals.py<br/>density map, divergence,<br/>counterflow, risk score"]
        S4["Step 4: prediction.py<br/>inflow / outflow rates<br/>N at 30, 60, 120 s"]
        S5["Step 5: digital_twin.py + homography.py<br/>pixels to floor plan avatars"]
        S6["Step 6: visualize.py<br/>annotated frame"]
        S1 --> S2 --> S3 --> S4 --> S5 --> S6
    end

    WK --> FUSE["get_global_analytics"]

    subgraph FUSE_STEPS["Global fusion"]
        direction TB
        F1["Global ID registry<br/>compact IDs across cameras"]
        F2["Re-ID dedup<br/>only between overlapping zones"]
        F3["Global headcount, max risk,<br/>summed forecasts"]
        F4{"Stampede rules<br/>headcount, forecast,<br/>risk over 0.60"}
        F1 --> F2 --> F3 --> F4
    end

    FUSE --> F1
    F4 -- "triggered" --> STA["alerts + stampede_event = STAMPEDE_A"]
    F3 --> AN["GET /api/analytics"]
    STA --> AN
    STA --> AE["GET /api/alarm_event"]
    S6 --> VF["GET /video_feed/camera_id<br/>MJPEG"]
```

#### Raising and clearing an incident

```mermaid
sequenceDiagram
    autonumber
    actor Op as Operator
    participant D as Admin dashboard
    participant S as Relay :5001
    participant F as Incident file on disk
    participant A as Screens in that audience

    Op->>D: Sign in (POST /relay/auth/login)
    Op->>D: Raise alert, pick hazard, Drill or Live
    D->>S: incident:raise {hazard, mode, requestId}, waits for ack
    S->>S: Re-check the session token
    S->>S: Live only if LIVE_ALERTS=enabled and the venue file is ready
    S->>F: Write new state to a temp file, then rename
    F-->>S: Committed
    S-->>D: ack {incident}
    S-->>A: incident (live screens never see drills)
    A->>S: incident:receipt received, then rendered
    S-->>D: incident-receipts (received / rendered counts)
    Op->>D: Clear alert or End drill
    D->>S: incident:clear {incidentId}
    S->>F: Commit the cleared revision
    S-->>A: incident with state cleared
```

If the ack never arrives, the dashboard retries with the same `requestId` and `issuedAt`. The relay saves the outcome of every accepted command, including ones that changed nothing, for 24 hours, so a retry gets the first answer instead of acting again. An older retry is refused with `request_expired`. A different hazard while one is active needs the operator to confirm a replacement. A screen that connects late gets the active incident in `incident-snapshot`.

#### Earthquake simulator (drills only)

```mermaid
sequenceDiagram
    autonumber
    actor Op as Operator
    participant D as Admin dashboard
    participant E as SEISMOS iframe /eew.html
    participant S as Relay :5001
    participant C as Drill screens

    Op->>D: Disaster Detection, then Earthquake
    D->>E: Open overlay iframe
    E->>E: Simulated P-wave and S-wave, risk severe for 3 s
    E-->>D: postMessage EEW_FLAG_E (accepted only from this iframe)
    D->>S: incident:raise {hazard EARTHQUAKE, mode drill, source seismos-drill}
    S-->>C: incident
    C->>C: Drop, cover, hold on (phase shelter, no routes yet)
    Op->>D: Shaking stopped: send routes
    D->>S: incident:phase {incidentId, phase evacuate}
    S-->>C: incident (new revision, phase evacuate)
    C->>C: Route to the assembly point
```

The simulator can never start a live alert; the relay refuses it with `simulator_must_be_drill`.

#### Phone or laptop as a camera

```mermaid
sequenceDiagram
    autonumber
    participant P as Phone /phone or camera_node.py
    participant F as Flask :5002
    participant M as MultiCameraManager
    participant W as CameraWorker
    participant D as Dashboard Public Movement

    P->>F: POST /api/enroll {camera_id} (behind the operator login)
    F-->>P: Upload token for that camera only
    loop About 6 to 15 frames per second
        P->>F: POST /api/stream_upload with frame, camera_id, X-Camera-Token
        F->>F: Check token, decode, downscale to 720 px wide
        F->>M: push_laptop_frame
        M->>W: Queue frame, drop old frames
        F-->>P: 200, 401 bad token, or 409 no free slot
    end
    W->>W: Run the 6-stage pipeline
    loop Every 1.5 s
        D->>F: GET /api/analytics
        F->>M: get_global_analytics
        M-->>F: De-duplicated headcount, risk, forecasts
        F-->>D: JSON
    end
```

#### Attendee and billboard screen states

```mermaid
stateDiagram-v2
    [*] --> Connecting
    Connecting --> Safe: session + incident-snapshot
    Safe --> Offline: disconnect
    Offline --> Safe: reconnect, snapshot replays active incident
    Safe --> Emergency: incident active
    Emergency --> Safe: incident cleared

    state Safe {
        [*] --> Waiting
        Waiting: Phone shows crowd level for the covered area, or "unavailable"
        Waiting: Billboard shows placeholder content
    }

    state Emergency {
        [*] --> Live
        [*] --> Drill
        Live: venue message, assembly point route, help contact
        Drill: "This is a drill" banner, no help call or hospital search
    }
```

---

## Repository layout

```
.
├── index.html, vite.config.ts, package.json   # CrowdShield React app (Vite)
├── src/
│   ├── pages/            Dashboard.tsx, AttendeeDisplay.tsx, BillboardDisplay.tsx
│   ├── components/       Header, ControlButtons, StatusPanel, QR / billboard / device panels,
│   │                     ConfirmationModal, DisasterDetectionModal, PublicMovementModal,
│   │                     EmergencyScreen, AttendeeWaitingScreen, heatmap/HeatmapPanel
│   ├── hooks/            useSocket (Socket.IO), useHeatmapStream (WebSocket), useHospitalNavigation
│   ├── services/         heatmapApi, hospitalLocator (OpenStreetMap Overpass), reverseGeocoding (Nominatim)
│   ├── utils/            speech (voice announcements), distance
│   │
│   ├── dashboard_server.py     # Flask control room (port 5002)
│   ├── multi_camera_manager.py # multi-camera workers + global fusion
│   ├── pipeline.py, detect_track.py, optical_flow.py, risk_signals.py,
│   ├── prediction.py, digital_twin.py, homography.py, visualize.py, config.py
│   ├── camera_node.py          # stream a camera or video to the control room
│   ├── main.py                 # standalone OpenCV desktop pipeline
│   ├── test_data_generator.py  # synthetic crowd video generator
│   └── templates/              # Flask pages: index, phone_capture, connect_camera
├── public/eew.html       # SEISMOS earthquake early-warning simulation
├── server/               # Node.js + Socket.IO central server (port 5001)
├── Crowd-density_Heatmap/
│   ├── backend/          # FastAPI CrowdVision heatmap engine (port 8000)
│   ├── frontend/         # Standalone CrowdVision dashboard (optional)
│   ├── docker/           # Dockerfiles + docker-compose for the heatmap engine
│   ├── docs/             # API.md, Architecture.md, Deployment.md
│   └── ieee_csv_logger.py
├── config.yaml           # control-room pipeline settings
├── data/                 # camera slots, calibrations, synthetic sample video
├── tests/                # tests for the Flask control room
├── scripts/fetch_models.sh  # Downloads and verifies yolov8s.pt for both engines
└── docs/screenshots/     # images used in this README
```

---

## Prerequisites

| Tool | Version used | Notes |
| --- | --- | --- |
| Python | 3.13 (3.10+ should work) | Used by the heatmap engine and the control room |
| Node.js | 26 (18+ should work) | Used by the web app and the central server |
| npm | ships with Node | |
| Google Chrome or another modern browser | | Webcam, geolocation and speech features need a browser |
| A crowd video (optional but recommended) | `.mp4` | See [Feeding it video](#feeding-it-video) |

A GPU is optional. The heatmap engine picks CUDA, Apple Silicon (`mps`) or CPU automatically. The control room uses CUDA if available, otherwise CPU.

PostgreSQL and Redis are **not** required. Without them the heatmap engine logs a warning and keeps running, with analytics history persistence turned off.

---

## Installation

Clone the repository, then run these steps from the repository root.

### 1. Python environment (heatmap engine and control room)

One virtual environment serves both Python services.

```bash
cd Crowd-density_Heatmap/backend
python3 -m venv .venv
source .venv/bin/activate            # Windows: .venv\Scripts\activate
pip install -r requirements.txt      # FastAPI engine: ultralytics, torch, opencv, fastapi...
pip install -r ../../requirements.txt  # control room extras: flask, requests, pyyaml, lapx
cp .env.example .env                 # engine settings (defaults work out of the box)
cd ../..
```

YOLO weights are not committed. Run `scripts/fetch_models.sh` once. It downloads `yolov8s.pt` and checks its SHA-256. Both engines use that file by default. Copy or symlink it into `Crowd-density_Heatmap/backend/` when you run the heatmap engine from there.

### 2. Web app (React dashboard)

```bash
npm install
```

### 3. Central server (Node + Socket.IO)

```bash
cd server
npm install
cd ..
```

---

## Running the project

### Quick demo (one command, no cameras)

Needs Node only. Once: `npm ci` in the repository root and in `server/`. Then, from the root:

```bash
npm run demo
```

It builds the dashboard and starts the relay on <http://localhost:5001>, drills only, with a scripted crowd that fills past DANGER in about a minute and empties while a drill evacuates. It prints the operator password (any name works). Open **<http://localhost:5001/demo>**: the operator console, an attendee phone and a billboard on one screen. Sign in (the billboard enrolls itself as `stage-billboard` a second later, so results show enrolled-screen timing), wait for DANGER, raise an **Overcrowding** drill, watch both screens switch, then end the drill and open **Incident history** → the drill → **Results**: per step, how many screens, open phones and push notifications it reached and how fast. Web push is on: open `/display?audience=drill` in Chrome and tap *Alert me even when this page is closed* to get the alert with that page closed. The password, secret and push keys are kept in `.demo/` (git-ignored), so phones stay opted in between runs; delete it to start fresh. It only listens on this computer; `DEMO_HOST=0.0.0.0` opens it to the network, but phones need HTTPS for push, so use the Docker setup below for real phones.

### Full setup

Open **four terminals** in the repository root and start one service in each. Start them in this order.

**Terminal 1: central server (port 5001)**

```bash
cd server
OPERATOR_PASSWORD='choose-one' CROWDSHIELD_SECRET='long-random-string' \
CROWDVISION_URL=http://localhost:8000/api/v1 CROWD_CAMERA_ID=cam-1 npm start
```

Without `OPERATOR_PASSWORD` the server prints a one-time password. Without `CROWDSHIELD_SECRET` operators are signed out on every restart. Use `SIMULATE_CROWD=1` instead of `CROWDVISION_URL` for a demo without cameras: a scripted crowd that fills up and empties during a drill evacuation, labelled as simulated on every screen and never sent to live screens.

**Terminal 2: CrowdVision heatmap engine (port 8000)**

```bash
cd Crowd-density_Heatmap/backend
source .venv/bin/activate
uvicorn app.main:app --host 0.0.0.0 --port 8000
```

**Terminal 3: digital twin control room (port 5002)**

```bash
source Crowd-density_Heatmap/backend/.venv/bin/activate
python src/dashboard_server.py          # add --https to let phones use their camera over LAN
```

On start-up it tries to open your laptop webcam as `cam_1`. On macOS your terminal must have camera permission (System Settings → Privacy & Security → Camera). If it does not, the camera shows as `STALE` and everything else still works.

**Terminal 4: web app (port 5173)**

```bash
npm run dev
```

### Check that everything is up

```bash
curl http://localhost:5001/health          # {"healthy":true}
curl http://localhost:8000/api/v1/health   # {"status":"ok", "device":"mps", ...}
curl http://localhost:5002/api/analytics   # JSON with global_headcount, cameras, alerts
```

### Open the screens

| Screen | URL | Who uses it |
| --- | --- | --- |
| Admin dashboard | http://localhost:5173/ | Event operator |
| Attendee phone screen | http://localhost:5173/display | Attendees (scan the QR code on the dashboard) |
| Digital billboard | http://localhost:5173/billboard | Roadside / venue LED screens |
| Control room | http://localhost:5173/control-room/ (or http://localhost:5002/) | Operator (also embedded under **Public Movement**) |
| Phone as a camera | http://`<laptop-ip>`:5002/phone | Any phone on the same Wi-Fi |
| Heatmap API docs | http://localhost:8000/docs | Developers |

To use phones and billboards on other devices, replace `localhost` with your laptop's LAN IP address (macOS: `ipconfig getifaddr en0`). Every device must be on the same network. The dashboard's QR code uses whatever address you opened the dashboard on, so open the dashboard via the LAN IP before attendees scan it.

### Run it with Docker (one HTTPS origin)

`deploy/compose.yaml` runs the whole stack behind Caddy, so every screen loads from one `https://` address and phones can use their cameras.

```bash
cp deploy/.env.example deploy/.env
docker run --rm caddy:2-alpine caddy hash-password   # paste the result into CAMERA_ADMIN_HASH, in single quotes
docker compose -f deploy/compose.yaml --env-file deploy/.env up -d --build
```

| Path | Goes to | Access |
| --- | --- | --- |
| `/`, `/display`, `/billboard`, `/relay/*`, `/socket.io/*` | Relay serving the built dashboard | Open; operator console needs `OPERATOR_PASSWORD` |
| `/api/*` | CrowdVision heatmap engine | Basic auth (`CAMERA_ADMIN_USER` / password) |
| `/control-room/*` | Flask control room, including `/control-room/phone` | Basic auth |

Deploy, readiness checks, backup and restore, camera and credential rotation, drill records and rollback are in the [operations runbook](docs/OPERATIONS.md). Set `SITE_ADDRESS` to a public domain for a real certificate, or keep `localhost` (Caddy's local certificate; other devices will warn). Incidents, the database and certificates live in Docker volumes. A camera node outside Docker connects with `python src/camera_node.py --server https://operator:<password>@<site>/control-room`. The images are CPU builds; set `YOLO_DEVICE` and swap in a CUDA torch for GPU hosts.

---

## Feeding it video

The dashboard is only interesting with people in front of a camera. You have three options.

### Option A: a crowd video file (best for demos)

**Heatmap engine.** Open the dashboard, click **Controls** in the heatmap panel, fill in *Camera ID*, *Name* and *Source* (an absolute path to an `.mp4`, an RTSP URL, or `0` for the webcam), then click **Add & Start Stream**. You can do the same from the command line:

```bash
curl -X POST http://localhost:8000/api/v1/camera/add \
  -H 'Content-Type: application/json' \
  -d '{"camera_id":"cam-video","name":"Demo Video Stream","source":"/absolute/path/to/crowd.mp4",
       "crowd_moderate_threshold":3,"crowd_crowded_threshold":6,"crowd_overcrowded_threshold":12}'
```

**Control room.** Stream the same video with the camera node. Loop it so it keeps playing:

```bash
source Crowd-density_Heatmap/backend/.venv/bin/activate
while true; do
  python src/camera_node.py --server http://localhost:5002 \
    --source /absolute/path/to/crowd.mp4 --id phone_android --fps 10
done
```

> **Note on camera IDs.** The control room allows at most four cameras, and the four slots are saved in `data/cctv_device_slots.json` (`cam_1`, `phone_android`, `webcam_942`, `webcam_963` in this repo). Reuse one of those IDs, or edit or delete that file to free slots. An unknown ID with all slots taken is rejected with an HTTP error.

> `data/sample_crowd.mp4` is a **synthetic** clip of moving circles made by `src/test_data_generator.py`. It is fine for checking the pipeline runs, but YOLO will count zero people in it. Use real crowd footage for a meaningful demo. The screenshots in this README use a real crowd video.

### Option B: a webcam

Use source `0` in the heatmap **Controls** form, or run `python src/camera_node.py --server http://localhost:5002 --source 0`.

### Option C: a phone

Start the control room with `python src/dashboard_server.py --https`, then on the phone open `https://<laptop-ip>:5002/phone`, accept the certificate warning, and tap **Start Streaming**. Browsers allow camera access only on `https://` or `localhost`.

---

## Feature walkthrough with screenshots

All screenshots below were captured from this project running locally on a MacBook (Apple Silicon, `mps` device), using a real crowd video as the camera source.

### 1. Admin dashboard

![Admin dashboard](docs/screenshots/01-dashboard.png)

The operator's main screen, at `http://localhost:5173/`:

- **Header:** **Disaster Detection** menu, the address of the central server, and a `LIVE` / `OFFLINE` connection pill.
- **Action bar:** **Raise SOS**, **Make Call** and **Send SMS** (both disabled, reserved for future work), and **Public Movement** (opens the control room).
- **Heatmap panel:** the live density heatmap from the heatmap engine. The floating badge shows the headcount and crowd level. The strip underneath shows *Headcount*, *Density Score*, *Peak Density*, *Movement Index*, *Pipeline FPS* and *Crowd Status*.
- **Right column:** a **Join Event** QR code linking to the attendee page, the **Digital Billboard** link with a copy button, and a list of currently **Connected Users**.
- **Footer:** server status, connected device count, current crowd count against venue capacity (100), and an overall `SAFE` / `WARNING` / `DANGER` status.

### 2. Heatmap views

The panel has three views. **Split View** puts the original camera feed next to the heatmap:

![Split view: raw CCTV next to density heatmap](docs/screenshots/02-heatmap-split.png)

**Raw Feed** shows only the camera:

![Raw feed](docs/screenshots/03-heatmap-raw.png)

The heatmap uses a "pure" mode by default: a grey background with coloured density only, so no faces are shown. Set `HEATMAP_MODE=overlay` in `Crowd-density_Heatmap/backend/.env` to blend the colours over the real video instead.

### 3. Adding and removing cameras

Click **Controls** to open the camera drawer. The left side lists active cameras with their live people count; the trash icon removes one. The form on the right registers a new stream from a file path, RTSP URL or webcam index.

![Camera controls drawer](docs/screenshots/04-heatmap-controls.png)

### 4. Public Movement: multi-camera control room

**Public Movement** opens the Flask control room inside the dashboard. It shows the fused global headcount, the stampede risk score, and the **30 s / 60 s / 120 s forecast** of how many people will be in the area. The **Local Webcam Node** tab streams this laptop's own webcam into the pipeline.

![Public Movement modal](docs/screenshots/05-public-movement.png)

The same control room is available full-screen at `http://localhost:5002/`. It adds the multi-camera grid (each camera tile shows `LIVE` or `STALE` with FPS), the **Digital Twin Mini Map** (a top-down floor plan with one dot per person), and a live warning and incident log.

![Flask digital twin control room](docs/screenshots/14-flask-control-room.png)

Extra cameras join from a browser. Open `/phone` on a phone or `/connect_camera` on a second laptop:

| Phone camera node (`/phone`) | Second laptop (`/connect_camera`) |
| --- | --- |
| ![Phone capture page](docs/screenshots/15-phone-capture.png) | ![Connect camera page](docs/screenshots/16-connect-camera.png) |

### 5. Raising an alert

Sign in, then click **Raise SOS**. The dialog always opens on **Drill**. **Live** is greyed out unless the relay runs with `LIVE_ALERTS=enabled` and a venue file that is not the bundled example.

![Alert confirmation dialog](docs/screenshots/06-sos-confirm.png)

After **Confirm**, the relay saves the incident to disk, then sends it to the screens in that audience. The dashboard shows how many screens received and rendered it, speaks the venue's message, and shows **Clear alert** (or **End drill**). If the relay does not answer, the dashboard says so and retries with the same request id. Screenshots in this section come from an earlier build and may differ in wording.

![Dashboard with an alert active](docs/screenshots/07-dashboard-sos-active.png)

### 6. Attendee phone screen

Attendees scan the QR code and land on `/display`. Normally they see the crowd level for the area the camera covers, or *unavailable* when no live camera reports. During an incident the screen shows the venue's message, a route to the assembly point from the venue file and the help contact. Drills say so at the top and hide the help call and hospital search. If the phone blocks the map tab, a plain link stays on screen.

| Normal | Overcrowding | Earthquake |
| --- | --- | --- |
| ![Attendee waiting screen](docs/screenshots/08-attendee-waiting.png) | ![Attendee emergency screen](docs/screenshots/09-attendee-emergency.png) | ![Attendee earthquake screen](docs/screenshots/10-attendee-earthquake.png) |

### 7. Digital billboard

`/billboard` is for venue screens. The normal state shows placeholder content (sample adverts, not a real ad feed). An incident takes over the whole screen with the venue's message, the assembly area and the time it was raised.

![Billboard normal state](docs/screenshots/11-billboard-normal.png)

| Overcrowding alert | Earthquake alert |
| --- | --- |
| ![Billboard emergency](docs/screenshots/12-billboard-emergency.png) | ![Billboard earthquake](docs/screenshots/13-billboard-earthquake.png) |

### 8. Disaster Detection: earthquake drill simulator

**Disaster Detection** opens the hazard menu. **Earthquake** opens **SEISMOS**, a simulated seismic sensor (`public/eew.html`, labelled *simulated, not live seismic data*). **Flood** is a placeholder.

![Disaster detection menu](docs/screenshots/18-disaster-menu.png)

SEISMOS runs a 55-second cycle through normal monitoring, micro-tremors, P-wave detection and S-wave arrival. When the shaking stays severe for 3 seconds it tells the dashboard, which starts an **earthquake drill**. It can not start a live alert.

![SEISMOS during an event](docs/screenshots/20-eew-auto-sos.png)

### 9. Heatmap engine API

The heatmap engine is a standalone microservice that other systems can call. Interactive Swagger docs are at `http://localhost:8000/docs`:

![CrowdVision API docs](docs/screenshots/17-heatmap-api-docs.png)

---

## Configuration

| File | Controls |
| --- | --- |
| `config.yaml` | Control-room pipeline: target FPS, device, YOLO model and confidence, optical-flow backend, risk weights, forecast horizons, overlay drawing options |
| `Crowd-density_Heatmap/backend/.env` (copy from `.env.example`) | Heatmap engine: YOLO model and device, heatmap look (`HEATMAP_SIGMA`, `HEATMAP_COLORMAP`, `HEATMAP_MODE`), crowd-level thresholds, max cameras, database and Redis URLs, logging |
| `data/cctv_device_slots.json` | Which camera ID owns which quarter of the digital-twin floor plan (max 4) |
| `data/camera_calibrations.json` | Per-camera homography points (camera pixels to floor plan) |
| `server/config/venue.json` (or `VENUE_CONFIG`) | Venue name, capacity, thresholds, the telemetry camera and the area it covers (`coverage`: `scope` zone or venue, `name`, `capacity`), help contact, assembly points, the message for each hazard, `messages.EARTHQUAKE.evacuate` (wording once the shaking stops), `messages.ALL_CLEAR` and `allClearSeconds` (how long screens show the all-clear, default 300). Each evacuate-phase message names its destination with `assemblyPointId` (an assembly point id, or `null` for "follow staff"); live alerts need it on every one. A destination that is not step-free is shown with the first step-free point as the alternative. Shelter and all-clear show no destination. The bundled file is marked `isExample` and can not be used for live alerts. |
| `src/multi_camera_manager.py` | `MAX_CCTV_DEVICES = 4`, `STAMPEDE_RISK_THRESHOLD = 0.60`, `STALE_RESULT_SEC = 3`. The control room is for evaluation: its alerts need motion risk, and stale cameras drop out of totals. |

Central server environment variables:

| Variable | Purpose |
| --- | --- |
| `OPERATOR_PASSWORD` | Shared operator password (random one printed if unset and no accounts are given) |
| `OPERATOR_ACCOUNTS` | Named logins instead, `name:password,name:password`; the audit log records who acted |
| `LIVE_ALERTS=enabled` | Allow live alerts. Off by default (drills only). The relay refuses to start unless the venue file is ready and `OPERATOR_ACCOUNTS` and `CROWDSHIELD_SECRET` are set. |
| `CROWDSHIELD_SECRET` | Signs operator sessions; set it so sessions survive restarts |
| `MANAGED_DISPLAYS` | Roster of enrolled billboards, `lobby-1,gate-2:drill` (`:drill` puts a screen on the drill roster). No keys: enroll each screen from the dashboard's Digital Billboard panel, which makes a one-time link (10 minutes). The screen swaps it for its own session, kept in its browser storage; Re-enroll or Revoke ends that session at once. Each incident fixes its expected roster when raised, so offline screens stay listed as missing. |
| `TELEMETRY_KEY` | Lets a camera service push counts to `POST /relay/telemetry` |
| `CROWDVISION_URL`, `CROWD_CAMERA_ID` | Poll one CrowdVision camera for the crowd count (URL includes `/api/v1`) |
| `SIMULATE_CROWD=1` | Random demo numbers, always labelled simulated |
| `DATA_DIR` | Where incidents and the audit log are stored (default `server/data`) |
| `VENUE_CONFIG`, `PORT`, `HOST`, `CORS_ORIGINS`, `STATIC_DIR` | Venue file, bind address, allowed origins, and an optional built dashboard to serve |

Web app: `VITE_SOCKET_URL` and `VITE_CONTROL_ROOM_URL` override the same-origin defaults. In development Vite proxies `/relay` and `/socket.io` to 5001, `/api` to 8000 and `/control-room` to 5002, so every screen uses one origin.

---

## APIs and real-time events

### Central server: Socket.IO on port 5001

Operators connect with a signed token (`auth: { token }`); screens connect with `auth: { clientType, audience: "live" | "drill", deviceId }`. Every operator command re-checks the token, so a signed-out or expired session stops working at once.

| Direction | Event | Payload |
| --- | --- | --- |
| operator → server | `incident:raise` (ack) | `{ hazard, mode: "live" \| "drill", source, requestId, issuedAt, replaces? }` |
| operator → server | `incident:clear` (ack) | `{ incidentId, requestId, issuedAt }` |
| operator → server | `incident:phase` (ack) | `{ incidentId, phase: "evacuate", requestId, issuedAt }`: an earthquake starts in `shelter`; this sends routes to every screen |
| screen → server | `incident:receipt` | `{ incidentId, revision, stage: "received" \| "rendered" }` |
| server → client | `session` | `{ venue }` (includes `liveEnabled`) |
| server → client | `incident-snapshot` | active incidents for that audience, sent on every connect |
| server → client | `incident` | one incident with its `revision` |
| server → operators | `devices`, `incident-receipts` | connected screens; received and rendered counts |
| server → operators | `session-ended` | the token expired or was revoked |
| server → all | `crowd-state` | `{ count, status, freshness, source, scope, scopeName, capacity, ageSeconds }`; live screens get no count unless the reading is live |

Ack errors include `live_disabled`, `simulator_must_be_drill`, `active_incident_exists`, `request_id_reused` and `session_expired`.

HTTP: `POST /relay/auth/login`, `POST /relay/auth/logout`, `GET /relay/auth/session`, `GET /relay/venue`, `GET /relay/incidents`, `POST /relay/telemetry` (with `X-Telemetry-Key`), `GET /relay/health`, `GET /health`. More detail in [`server/README.md`](server/README.md).

### Control room: Flask on port 5002

| Method | Path | Purpose |
| --- | --- | --- |
| GET | `/` | Control-room web page |
| GET | `/phone`, `/connect_camera` | Browser camera nodes |
| GET | `/video_feed/<camera_id>` | Annotated MJPEG stream for one camera (404 for unknown ids) |
| POST | `/api/enroll` | `{camera_id}`: issue (or rotate) an upload token for that camera. Behind the operator login. Saved before it takes effect; a `CAMERA_TOKENS` seed never overrides a rotation or revocation. |
| POST | `/api/stream_upload` | Push one JPEG frame, at most 2 MB and 4096×4096 (`multipart`: `frame`, `camera_id`, `device_name`; header `X-Camera-Token`) |
| POST | `/api/add_camera` | `{camera_id, name, source}`: open a webcam index, RTSP or HTTP source on the server |
| POST | `/api/remove_camera` | `{camera_id}`: stop a camera, free its slot and revoke its upload token. It stays refused until enrolled again. |
| GET | `/api/camera_tokens` | Enrolled devices: when each was enrolled, whether it is revoked or seeded from `CAMERA_TOKENS` |
| POST | `/api/heartbeat` | `{camera_id}` with `X-Camera-Token`: keep-alive (404 for a camera that never uploaded) |
| GET | `/api/analytics` | Global headcount, max risk, 30/60/120 s forecasts, per-camera health, digital-twin avatars, alerts |
| GET | `/api/alarm_event` | `STAMPEDE_A` as plain text when a stampede alert is active, otherwise `204 No Content` |

### Heatmap engine: FastAPI on port 8000 (prefix `/api/v1`)

| Method | Path | Purpose |
| --- | --- | --- |
| GET | `/health` | Status, compute device, active cameras, uptime |
| POST | `/camera/add`, `/camera/remove` | Start or stop a camera pipeline |
| GET | `/camera/list?include_disabled=true` | Cameras with FPS and people count |
| GET | `/analytics/current?fresh=true` | Latest reading with `state`, `source_kind`, `stale` and `captured_at`; `fresh=true` refuses old data |
| GET | `/analytics/history`, `/analytics/alerts` | Stored analytics and alerts (needs Postgres; 503 when storage is down) |
| GET | `/heatmap/latest` | Latest heatmap frame as base64 JPEG |
| GET | `/stream/mjpeg?camera_id=&kind=overlay\|raw` | MJPEG stream |
| WS | `/stream/live?camera_id=` | JSON frames; follows a replaced camera, closes with 4404 when it is removed |
| POST/GET | `/location/update`, `/location/current?camera_id=` | Device GPS location for one running camera (404 otherwise), kept for an hour, for the CSV logger |

Replacing a camera starts the new source first and swaps only once it streams (`REPLACE_READY_SECONDS`, default 20). Full reference: [`Crowd-density_Heatmap/docs/API.md`](Crowd-density_Heatmap/docs/API.md).

### CSV people-count logger

```bash
source Crowd-density_Heatmap/backend/.venv/bin/activate
python Crowd-density_Heatmap/ieee_csv_logger.py --lat -37.72 --lon 145.05 --location "Main gate"
python Crowd-density_Heatmap/ieee_csv_logger.py --location-source gps --camera-id phone_1
```

The logger appends `Serial_Number, Date, Time, Timestamp, People_Count, Camera_ID, Location, Latitude, Longitude, Count_Status, Location_Source, Captured_At` every interval (default 120 s). `Captured_At` is when the camera took the frame behind the count. When there is no current reading it writes an empty count with the reason in `Count_Status`, never a fake zero.

Location comes from one source you pick, never a mix: `--location-source fixed` (default) needs a surveyed `--lat/--lon` (or `GEO_LATITUDE`/`GEO_LONGITUDE`); `--location-source gps` uses the camera's own recent phone fix and leaves the fields empty (`gps_unavailable`) when there is none. The location API only accepts fixes for cameras that are running. If CrowdVision sits behind the proxy's login, pass `--auth user:password` or set `CROWDVISION_AUTH`. Older CSV files are padded with the new columns on start. Other options: `--camera-id`, `--location`, `--run-once`, `--serial-port`/`--baudrate`. The output CSV is git-ignored.

### Standalone desktop pipeline

`src/main.py` runs the control-room pipeline in an OpenCV window, without any web services:

```bash
python src/main.py --source /path/to/crowd.mp4      # or --webcam
python src/main.py --source 0 --backend farneback --save-json out.json
```

---

## Running the tests

```bash
source Crowd-density_Heatmap/backend/.venv/bin/activate

# Flask control room
python -m pytest -q tests

# Heatmap engine
cd Crowd-density_Heatmap/backend && python -m pytest -q && cd ../..

# Relay (and its fan-out load test: N screens on loopback, prints p50/p95)
cd server && npm test && npm run loadtest -- --displays 1000 && cd ..

# Web app type-check and lint
npx tsc -b && npm run lint
```

GitHub Actions runs all of these, plus the CrowdVision frontend build and a check of the Docker config, on every pull request.

---

## Troubleshooting

| Symptom | Cause and fix |
| --- | --- |
| Dashboard header shows `OFFLINE` and raising says *not connected* | The relay on port 5001 is not running, or the device can not reach it. Start `server/` and use the laptop's LAN IP on other devices. |
| **Live** is greyed out in the alert dialog | The relay runs drills only. Set `LIVE_ALERTS=enabled` with your own venue file (not the example). |
| Relay exits with *venue config is not ready for live alerts* | The venue file is the example, or lacks assembly points, messages or a help contact. Fix the listed items. |
| Attendee screen shows crowd level *unavailable* | No live camera has reported for the telemetry camera in `staleAfterSeconds`. Check `CROWDVISION_URL` and `CROWD_CAMERA_ID`. Recorded clips show only to operators and drill screens. |
| Heatmap panel says *DISCONNECTED / Backend service offline* | The FastAPI engine on port 8000 is not running. |
| Heatmap shows `0 PPL` on the sample video | `data/sample_crowd.mp4` is synthetic circles, not people. Use real footage. |
| Control-room camera is `STALE` or black | macOS has not granted your terminal camera access, or no frames are arriving. Grant camera permission, or stream a video with `camera_node.py`. |
| `OpenCV: not authorized to capture video` in the Flask log | Same macOS camera-permission issue. The rest of the system keeps working. |
| *Insecure Context (HTTP)* when starting the webcam from another device | Browsers allow the camera only on `https://` or `localhost`. Run the Flask server with `--https`, or use the laptop itself. |
| `camera_node.py` cannot connect | Pass `--server http://<host>:5002` (or the dashboard URL ending in `/control-room` when proxied). |
| Camera node gets HTTP 401 | The upload token is missing or wrong. Phones and laptops enroll from the control-room pages; headless nodes take `--token` (or `CAMERA_TOKEN`) from `CAMERA_TOKENS`. |
| Camera node gets HTTP 409 | All four camera slots are taken. Reuse an ID from `data/cctv_device_slots.json` or remove a camera. |
| Phones warn about the certificate on the Docker stack | With `SITE_ADDRESS=localhost` Caddy uses its own local CA. Use a real domain, or trust Caddy's root certificate on each device. |
| Port already in use | Find the process with `lsof -iTCP:<port> -sTCP:LISTEN`, then stop it. |
| First start is slow | Ultralytics and PyTorch are loading, and missing weights are downloading. |

---

## Known limitations

This is a pilot-stage prototype. Read these before relying on it.

- **Drills by default.** Live alerts need `LIVE_ALERTS=enabled` and a venue file you have checked. The bundled venue file is an example.
- **One crowd camera feeds the relay.** The attendee crowd level covers only the area in `telemetry.coverage`, not the whole venue. Counts are not calibrated against ground truth yet; treat them as a guide.
- **Receipt counts live in memory.** Incidents and the audit log survive a relay restart; who received what does not.
- **Load tested on loopback only.** With 1000 drill screens on one machine, every screen's "rendered" receipt reaches the operator within 151 ms (p95). Venue Wi-Fi and mobile networks are not measured yet; see [`docs/OPERATIONS.md`](docs/OPERATIONS.md#9-measured-load-loopback).
- **Two places manage cameras.** The heatmap engine (port 8000) and the control room (port 5002) each have their own cameras and counts. The relay reads only the heatmap engine. The standalone frontend in `Crowd-density_Heatmap/frontend` is a developer tool and not part of the pilot.
- **Channels:** only the dashboard, open attendee pages and enrolled billboards are in pilot scope. Make Call, Send SMS, push, PA and Flood detection are out of scope and do nothing ([scope table](docs/OPERATIONS.md#1-what-a-pilot-covers)). Billboard adverts are sample content.
- **Cross-camera merge and forecasts are evaluation only**, and are labelled so on every screen.
- **SEISMOS is a simulation** and only starts drills.
- Hospital lookup and reverse geocoding call public OpenStreetMap services (Overpass, Nominatim) and need internet access.

---

## Tech stack

- **Frontend:** React 19, TypeScript, Vite 6, Tailwind CSS 4, React Router 7, Socket.IO client, lucide-react, qrcode.react, Web Speech API, Geolocation API
- **Central server:** Node.js, Express 4, Socket.IO 4
- **Computer vision:** Ultralytics YOLOv8 / YOLOv11, ByteTrack, PyTorch (CUDA / MPS / CPU), OpenCV, RAFT optical flow (torchvision), SciPy, NumPy
- **Services:** Flask 3 (control room), FastAPI + Uvicorn (heatmap engine), optional PostgreSQL (SQLAlchemy async) and Redis
- **Mapping:** OpenStreetMap Overpass and Nominatim, Google Maps directions links
