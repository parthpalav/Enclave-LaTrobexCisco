"""
CrowdFlow Camera Node
=====================
Streams any camera source to the Central Dashboard Server.

Supported Sources:
  --source 0            → Laptop/USB webcam (index)
  --source rtsp://...   → RTSP IP camera or phone streaming app
  --source http://...   → HTTP MJPEG stream (IP Webcam Android app, DroidCam, etc.)

Phone Setup (No App Required — Web Browser):
  Open  http://<HOST_IP>:<PORT>/phone  on the phone browser.
  The dashboard server serves a browser-based capture page that uses the
  phone's rear camera via WebRTC getUserMedia and POSTs frames via fetch().

Phone Setup (IP Webcam Android App — Most Reliable):
  1. Install "IP Webcam" from Play Store (free).
  2. Tap "Start Server" → note the IP shown (e.g. http://192.168.1.20:8080).
  3. On this laptop run:
     python src/camera_node.py --server http://<HOST_IP>:5002 --source http://192.168.1.20:8080/video --id phone_1

iPhone (EpocCam / Camo):
  Install EpocCam or Camo → exposes RTSP or USB source.
"""

import cv2
import argparse
import os
import time
import requests
import socket
import threading
import sys
import warnings

# Certificates are verified by default. --insecure turns that off for a LAN test
# with a self-signed certificate; never use it on a shared network.
VERIFY_TLS = True

# ──────────────────────────────────────────────
# Helpers
# ──────────────────────────────────────────────

def get_default_node_id():
    try:
        return f"cam_{socket.gethostname().replace('-', '_').replace(' ', '_')}"
    except Exception:
        return "cam_node"

def is_http_mjpeg(source: str) -> bool:
    return source.startswith("http://") or source.startswith("https://")

def is_rtsp(source: str) -> bool:
    return source.startswith("rtsp://") or source.startswith("rtsps://")

# ──────────────────────────────────────────────
# Frame sender thread (non-blocking upload)
# ──────────────────────────────────────────────

class FrameSender(threading.Thread):
    """
    Sends JPEG frames to the central server in a background thread,
    so camera capture is never blocked by slow network.
    """
    def __init__(self, server_url: str, cam_id: str, fps: int, token: str = ""):
        super().__init__(daemon=True)
        self.server_url = server_url
        self.cam_id = cam_id
        self.last_problem = None
        self.frame_delay = 1.0 / max(1, fps)
        self._pending = None
        self._lock = threading.Lock()
        self._running = True
        self.session = requests.Session()
        self.session.headers.update({"Connection": "keep-alive"})
        if token:
            self.session.headers["X-Camera-Token"] = token
        self._consecutive_errors = 0

    def push(self, jpeg_bytes: bytes):
        """Called from capture thread to stage the latest frame."""
        with self._lock:
            self._pending = jpeg_bytes

    def run(self):
        while self._running:
            t0 = time.time()
            with self._lock:
                frame_bytes = self._pending
                self._pending = None

            if frame_bytes is not None:
                try:
                    resp = self.session.post(
                        self.server_url,
                        files={"frame": ("frame.jpg", frame_bytes, "image/jpeg")},
                        data={"camera_id": self.cam_id},
                        timeout=5.0,
                        verify=VERIFY_TLS
                    )
                    # A refused frame is not a delivered frame: report it once per distinct reason.
                    problem = None if resp.ok else f"HTTP {resp.status_code}: {resp.text[:120]}"
                    if problem != self.last_problem:
                        print(f"[CameraNode] Frames refused ({problem})" if problem else "[CameraNode] ✓ Frames accepted")
                        self.last_problem = problem
                    self._consecutive_errors = 0
                except Exception:
                    self._consecutive_errors += 1
                    backoff = min(3.0, 0.2 * self._consecutive_errors)
                    print(f"[CameraNode] Network error (attempt {self._consecutive_errors}), retrying in {backoff:.1f}s...")
                    time.sleep(backoff)

            elapsed = time.time() - t0
            sleep_rem = self.frame_delay - elapsed
            if sleep_rem > 0:
                time.sleep(sleep_rem)

    def stop(self):
        self._running = False


# ──────────────────────────────────────────────
# Heartbeat thread — tells server node is alive
# ──────────────────────────────────────────────

class HeartbeatThread(threading.Thread):
    def __init__(self, base_url: str, cam_id: str, token: str = ""):
        super().__init__(daemon=True)
        self.url = base_url.rstrip("/") + "/api/heartbeat"
        self.cam_id = cam_id
        self.headers = {"X-Camera-Token": token} if token else {}
        self._running = True

    def run(self):
        s = requests.Session()
        while self._running:
            try:
                s.post(self.url, json={"camera_id": self.cam_id}, headers=self.headers, timeout=3.0, verify=VERIFY_TLS)
            except Exception:
                pass
            time.sleep(5)

    def stop(self):
        self._running = False


# ──────────────────────────────────────────────
# Open video source with auto-retry
# ──────────────────────────────────────────────

def open_source(source) -> cv2.VideoCapture:
    if isinstance(source, str) and source.isdigit():
        source = int(source)
    cap = cv2.VideoCapture(source)
    if isinstance(source, int):
        cap.set(cv2.CAP_PROP_FRAME_WIDTH, 1280)
        cap.set(cv2.CAP_PROP_FRAME_HEIGHT, 720)
        cap.set(cv2.CAP_PROP_FPS, 30)
    return cap


# ──────────────────────────────────────────────
# Main capture loop
# ──────────────────────────────────────────────

def main():
    parser = argparse.ArgumentParser(description="CrowdFlow Camera Node — Stream any camera to the Central Dashboard")
    parser.add_argument("--server",  type=str, default="http://localhost:5002",
                        help="Central dashboard URL  (e.g. http://192.168.1.15:8080)")
    parser.add_argument("--source",  type=str, default="0",
                        help="Camera source: 0=webcam, rtsp://..., http://phone_ip:8080/video")
    parser.add_argument("--fps",     type=int, default=15,
                        help="Target streaming FPS (default 15)")
    parser.add_argument("--quality", type=int, default=70,
                        help="JPEG quality 1-100 (default 70, lower = faster)")
    parser.add_argument("--id",      type=str, default=None,
                        help="Custom camera ID (default: hostname-based)")
    parser.add_argument("--flip",    action="store_true",
                        help="Flip frame horizontally (mirror mode)")
    parser.add_argument("--token",   type=str, default=os.environ.get("CAMERA_TOKEN", ""),
                        help="Upload token for this camera id (from POST /api/enroll); or set CAMERA_TOKEN")
    parser.add_argument("--insecure", action="store_true",
                        help="Skip TLS certificate checks (self-signed LAN testing only)")
    args = parser.parse_args()
    global VERIFY_TLS
    if args.insecure:
        VERIFY_TLS = False
        warnings.filterwarnings('ignore', message='Unverified HTTPS request')
        print("[WARN] TLS certificate verification is OFF (--insecure).")

    cam_id = args.id or get_default_node_id()
    server_url = args.server.rstrip("/") + "/api/stream_upload"

    print("=" * 55)
    print("  CrowdFlow Camera Node")
    print(f"  Camera ID  : {cam_id}")
    print(f"  Source     : {args.source}")
    print(f"  Server     : {server_url}")
    print(f"  Target FPS : {args.fps}  |  JPEG Quality: {args.quality}")
    print("=" * 55)

    # Check the server is reachable AND accepts this camera: a 401 means the token is missing or wrong.
    try:
        r = requests.post(
            args.server.rstrip("/") + "/api/heartbeat",
            json={"camera_id": cam_id},
            headers={"X-Camera-Token": args.token} if args.token else {},
            timeout=5,
            verify=VERIFY_TLS,
        )
        if r.status_code == 401:
            print("[CameraNode] ✗ The control room refused this camera: it needs a valid upload token.")
            print("  Enroll it (POST /api/enroll with {\"camera_id\": \"%s\"} as an operator) and pass --token." % cam_id)
            sys.exit(1)
        if r.status_code not in (200, 404):  # 404 just means not registered yet; the first frame does that
            print(f"[CameraNode] ✗ Unexpected answer from the control room: HTTP {r.status_code}")
            sys.exit(1)
        print("[CameraNode] ✓ Control room reachable and accepts this camera")
    except Exception as e:
        print(f"[CameraNode] ✗ Cannot reach server: {e}")
        print("[CameraNode] Make sure:")
        print("  1. Dashboard server is running on the host laptop")
        print("  2. Windows Firewall allows the port (run as Admin):")
        print(f"     New-NetFirewallRule -DisplayName CrowdFlow -Direction Inbound -Protocol TCP -LocalPort <PORT> -Action Allow")
        sys.exit(1)

    # Start background sender & heartbeat
    sender = FrameSender(server_url, cam_id, fps=args.fps, token=args.token)
    sender.start()

    heartbeat = HeartbeatThread(args.server, cam_id, token=args.token)
    heartbeat.start()

    print(f"[CameraNode] Streaming live feed to {server_url} ...")
    print("[CameraNode] Press Ctrl+C to stop.\n")

    source = args.source
    cap = None
    consecutive_fails = 0
    MAX_FAILS = 30

    try:
        while True:
            # (Re-)open source
            if cap is None or not cap.isOpened():
                print(f"[CameraNode] Opening source: {source}")
                cap = open_source(source)
                if not cap.isOpened():
                    print(f"[CameraNode] Could not open {source}. Retrying in 3s...")
                    time.sleep(3)
                    continue
                consecutive_fails = 0

            ret, frame = cap.read()

            if not ret:
                consecutive_fails += 1
                if consecutive_fails >= MAX_FAILS:
                    print(f"[CameraNode] Lost stream ({consecutive_fails} consecutive failures). Reopening...")
                    cap.release()
                    cap = None
                    consecutive_fails = 0
                    time.sleep(1)
                continue

            consecutive_fails = 0

            if args.flip:
                frame = cv2.flip(frame, 1)

            # Resize for network efficiency
            h, w = frame.shape[:2]
            if w > 1280:
                scale = 1280 / w
                frame = cv2.resize(frame, (1280, int(h * scale)))

            ok, jpeg = cv2.imencode(
                ".jpg", frame,
                [cv2.IMWRITE_JPEG_QUALITY, args.quality]
            )
            if ok:
                sender.push(jpeg.tobytes())

    except KeyboardInterrupt:
        print("\n[CameraNode] Stopped by user.")
    finally:
        sender.stop()
        heartbeat.stop()
        if cap is not None:
            cap.release()


if __name__ == "__main__":
    main()
