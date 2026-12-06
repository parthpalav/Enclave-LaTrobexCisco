import os
import time
import cv2
import argparse
import numpy as np
import re
from flask import Flask, render_template, Response, jsonify, request
from multi_camera_manager import MultiCameraManager

app = Flask(__name__, template_folder="templates")
app.config["MAX_CONTENT_LENGTH"] = 2 * 1024 * 1024  # one JPEG frame; Flask answers 413 above this

CAMERA_ID_RE = re.compile(r"[A-Za-z0-9_-]{1,64}")
NAME_RE = re.compile(r"[A-Za-z0-9 _()\-]{1,80}")
MAX_FRAME_PIXELS = 4096 * 4096


def jpeg_dimensions(data: bytes):
    """Read width and height from the JPEG header without decoding the image."""
    if data[:2] != b"\xff\xd8":
        return None
    i = 2
    while i + 9 < len(data):
        if data[i] != 0xFF:
            i += 1
            continue
        marker = data[i + 1]
        if marker in (0xD8, 0x01, 0xFF) or 0xD0 <= marker <= 0xD7:
            i += 2 if marker != 0xFF else 1
            continue
        if 0xC0 <= marker <= 0xCF and marker not in (0xC4, 0xC8, 0xCC):
            h = int.from_bytes(data[i + 5:i + 7], "big")
            w = int.from_bytes(data[i + 7:i + 9], "big")
            return w, h
        i += 2 + int.from_bytes(data[i + 2:i + 4], "big")
    return None


def valid_pull_source(source: str) -> bool:
    s = str(source).strip()
    return s.isdigit() or s.lower().startswith(("rtsp://", "rtsps://", "http://", "https://"))
BASE_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
config_path = os.path.join(BASE_DIR, "config.yaml")
camera_manager = MultiCameraManager(config_path)

def generate_camera_stream(camera_id: str):
    """
    MJPEG live stream generator for specified camera_id.
    """
    while True:
        if camera_id in camera_manager.workers:
            worker = camera_manager.workers[camera_id]
            frame = worker.get_stream_frame()
            if frame is not None:
                ret, buffer = cv2.imencode('.jpg', frame, [int(cv2.IMWRITE_JPEG_QUALITY), 70])
                if ret:
                    frame_bytes = buffer.tobytes()
                    yield (b'--frame\r\n'
                           b'Content-Type: image/jpeg\r\n\r\n' + frame_bytes + b'\r\n')
        time.sleep(0.04)

@app.route('/')
def index():
    return render_template('index.html')

@app.route('/connect_camera')
def connect_camera():
    return render_template('connect_camera.html')

@app.route('/video_feed/<camera_id>')
def video_feed(camera_id):
    return Response(generate_camera_stream(camera_id), mimetype='multipart/x-mixed-replace; boundary=frame')

@app.route('/api/stream_upload', methods=['POST'])
def stream_upload():
    """
    Instant non-blocking stream upload receiver (<2ms response time).
    Prevents client read timeouts on secondary laptops.
    """
    if 'frame' not in request.files:
        return jsonify({"error": "no frame"}), 400

    camera_id = request.form.get('camera_id', 'laptop_2').strip()
    device_name = request.form.get('device_name', '').strip()
    if not CAMERA_ID_RE.fullmatch(camera_id):
        return jsonify({"error": "camera_id must contain only letters, numbers, _ or -"}), 400
    if device_name and not NAME_RE.fullmatch(device_name):
        return jsonify({"error": "device_name contains unsupported characters"}), 400
    file = request.files['frame']
    img_bytes = file.read()
    dims = jpeg_dimensions(img_bytes)
    if dims is None:
        return jsonify({"error": "frame must be a JPEG image"}), 415
    if dims[0] * dims[1] > MAX_FRAME_PIXELS or 0 in dims:
        return jsonify({"error": "frame dimensions are out of range"}), 413

    # Fast numpy decode
    nparr = np.frombuffer(img_bytes, np.uint8)
    frame = cv2.imdecode(nparr, cv2.IMREAD_COLOR)

    if frame is not None:
        h, w = frame.shape[:2]
        if w > 720:
            scale = 720.0 / float(w)
            frame = cv2.resize(frame, (720, max(1, int(h * scale))), interpolation=cv2.INTER_AREA)
        result = camera_manager.push_laptop_frame(camera_id, frame, name=device_name or None)
        if result == "full":
            return jsonify({"error": "maximum of four CCTV devices reached", "camera_id": camera_id}), 409
        if result == "conflict":
            return jsonify({"error": "this camera id is used by a network camera", "camera_id": camera_id}), 409
        return jsonify({"success": True, "camera_id": camera_id}), 200

    return jsonify({"error": "invalid image"}), 400

@app.route('/api/analytics')
def get_analytics():
    data = camera_manager.get_global_analytics()
    return jsonify(data)

@app.route('/api/alarm_event')
def get_alarm_event():
    data = camera_manager.get_global_analytics()
    if data.get("stampede_event") == "STAMPEDE_A":
        return Response("STAMPEDE_A", mimetype="text/plain")
    return Response("", status=204, mimetype="text/plain")

@app.route('/api/heartbeat', methods=['POST'])
def heartbeat():
    """Lightweight endpoint: camera nodes ping this every 5s to confirm they are alive."""
    data = request.get_json() or {}
    cam_id = data.get("camera_id", "unknown")
    if cam_id in camera_manager.workers:
        camera_manager.workers[cam_id].last_heartbeat = time.time()
    return jsonify({"ok": True}), 200

@app.route('/phone')
def phone_capture():
    """Browser-based camera capture page — open on phone browser over LAN."""
    return render_template('phone_capture.html')

@app.route('/api/add_camera', methods=['POST'])
def add_camera():
    req = request.get_json(silent=True) or {}
    cam_id = str(req.get("camera_id") or f"cam_{len(camera_manager.workers) + 1}")
    name = str(req.get("name") or f"Camera {len(camera_manager.workers) + 1}")
    source = str(req.get("source", "")).strip()
    if not CAMERA_ID_RE.fullmatch(cam_id):
        return jsonify({"success": False, "error": "camera_id must contain only letters, numbers, _ or -"}), 400
    if not NAME_RE.fullmatch(name):
        return jsonify({"success": False, "error": "name contains unsupported characters"}), 400
    if not valid_pull_source(source):
        return jsonify({"success": False, "error": "source must be a device number or an rtsp/http(s) URL"}), 400
    if cam_id in camera_manager.workers:
        return jsonify({"success": False, "error": "a camera with this id is already connected"}), 409
    if not camera_manager.add_camera(cam_id, name, source):
        return jsonify({"success": False, "error": "maximum of four CCTV devices reached"}), 409
    return jsonify({"success": True, "camera_id": cam_id, "name": name}), 201


@app.route('/api/remove_camera', methods=['POST'])
def remove_camera():
    cam_id = str((request.get_json(silent=True) or {}).get("camera_id", ""))
    if not camera_manager.remove_camera(cam_id):
        return jsonify({"success": False, "error": "camera not found"}), 404
    return jsonify({"success": True, "camera_id": cam_id})

def main():
    parser = argparse.ArgumentParser(description="Central Digital Twin Control Room Dashboard Server")
    parser.add_argument("--port",  type=int, default=5002, help="Web dashboard HTTP port (default 5002)")
    parser.add_argument("--host",  type=str, default="0.0.0.0", help="Host IP address to bind (0.0.0.0 for LAN)")
    parser.add_argument("--https", action="store_true", help="Enable HTTPS (required for phone camera access via browser)")
    args = parser.parse_args()

    proto = "https" if args.https else "http"
    print(f"==========================================================")
    print(f"  Central Digital Twin & Crowd Prediction Dashboard       ")
    print(f"  Dashboard : {proto}://localhost:{args.port}              ")
    print(f"  Phone Cam : {proto}://192.168.1.15:{args.port}/phone     ")
    print(f"==========================================================")
    if args.https:
        print("  [HTTPS] Phone will show 'Not Secure' warning — tap Advanced → Proceed")
        print(f"==========================================================")

    # Initialize physical webcam gracefully
    try:
        camera_manager.add_camera("cam_1", "Camera 1 (Main Webcam)", 0)
    except Exception as err:
        print(f"[MultiCam] Notice: Local webcam 0 not initialized ({err}). Ready for push-stream nodes.")

    ssl_context = 'adhoc' if args.https else None
    try:
        app.run(host=args.host, port=args.port, debug=False, threaded=True, ssl_context=ssl_context)
    finally:
        camera_manager.stop_all()

if __name__ == "__main__":
    main()
