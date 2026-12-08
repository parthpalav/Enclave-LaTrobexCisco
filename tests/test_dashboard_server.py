import io
import sys
import os
import pytest
import numpy as np
import cv2

# Add src to python path so imports resolve correctly
sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "src")))

import time

import multi_camera_manager as mcm
from dashboard_server import app, camera_manager, jpeg_dimensions


@pytest.fixture(autouse=True)
def isolated_slots(tmp_path, monkeypatch):
    """Keep slot assignments out of the tracked data/ file and start each test clean."""
    monkeypatch.setattr(mcm, "_SLOT_REGISTRY_FILE", str(tmp_path / "slots.json"))
    mcm.CAMERA_ZONES.clear()
    camera_manager.stop_all()
    yield
    camera_manager.stop_all()
    mcm.CAMERA_ZONES.clear()


def _jpeg(w=64, h=48):
    _, buffer = cv2.imencode('.jpg', np.zeros((h, w, 3), dtype=np.uint8))
    return buffer.tobytes()

@pytest.fixture
def client():
    app.config['TESTING'] = True
    with app.test_client() as client:
        yield client

def test_index_route(client):
    """Test main digital twin dashboard route."""
    res = client.get('/')
    assert res.status_code == 200

def test_connect_camera_route(client):
    """Test connect camera template route."""
    res = client.get('/connect_camera')
    assert res.status_code == 200

def test_phone_capture_route(client):
    """Test phone camera capture page route."""
    res = client.get('/phone')
    assert res.status_code == 200

def test_get_analytics(client):
    """Test telemetry analytics API endpoint."""
    res = client.get('/api/analytics')
    assert res.status_code == 200
    data = res.get_json()
    assert isinstance(data, dict)
    assert "global_headcount" in data
    assert "global_max_risk" in data
    assert "active_cameras_count" in data

def test_get_alarm_event(client):
    """Test alarm event endpoint."""
    res = client.get('/api/alarm_event')
    assert res.status_code in [200, 204]

def test_heartbeat_endpoint(client, tokens):
    """A heartbeat from a registered camera is acknowledged with its frame age."""
    assert _upload(client, "test_webcam_1").status_code == 200
    res = client.post('/api/heartbeat', json={"camera_id": "test_webcam_1"})
    assert res.status_code == 200
    assert res.get_json()["registered"] is True

def test_add_camera_endpoint(client):
    """Test registration of a camera stream."""
    res = client.post('/api/add_camera', json={
        "camera_id": "cam_1",
        "name": "Camera 1 (Main Webcam)",
        "source": "0"
    })
    assert res.status_code == 201
    data = res.get_json()
    assert data["camera_id"] == "cam_1"
    assert data["name"] == "Camera 1 (Main Webcam)"

def test_stream_upload_no_frame(client):
    """Test stream_upload returns 400 when frame file is missing."""
    res = client.post('/api/stream_upload', data={})
    assert res.status_code == 400
    assert res.get_json() == {"error": "no frame"}

def test_stream_upload_invalid_camera_id(client):
    """Test stream_upload rejects invalid camera_id characters."""
    img = np.zeros((100, 100, 3), dtype=np.uint8)
    _, buffer = cv2.imencode('.jpg', img)
    data = {
        'frame': (io.BytesIO(buffer.tobytes()), 'test.jpg'),
        'camera_id': 'invalid cam_id!!!'
    }
    res = client.post('/api/stream_upload', data=data, content_type='multipart/form-data')
    assert res.status_code == 400
    assert "camera_id must contain" in res.get_json()["error"]

def test_stream_upload_valid_frame(client):
    """Test stream_upload accepts and decodes valid JPEG frames."""
    img = np.zeros((480, 640, 3), dtype=np.uint8)
    cv2.putText(img, "Test Frame", (50, 50), cv2.FONT_HERSHEY_SIMPLEX, 1, (255, 255, 255), 2)
    _, buffer = cv2.imencode('.jpg', img)

    data = {
        'frame': (io.BytesIO(buffer.tobytes()), 'frame.jpg'),
        'camera_id': 'phone_1',
        'device_name': 'Pytest Node'
    }
    res = client.post('/api/stream_upload', data=data, content_type='multipart/form-data')
    assert res.status_code == 200
    data_res = res.get_json()
    assert data_res["success"] is True
    assert data_res["camera_id"] == "phone_1"
    worker = camera_manager.workers["phone_1"]
    deadline = time.time() + 20
    while worker.frames_processed == 0 and time.time() < deadline:
        time.sleep(0.1)
    assert worker.frames_received == 1
    assert worker.frames_processed >= 1, "the worker should actually run the pipeline on the frame"


def test_upload_rejects_non_jpeg_and_huge_frames(client):
    _, png = cv2.imencode('.png', np.zeros((10, 10, 3), dtype=np.uint8))
    res = client.post('/api/stream_upload', data={'frame': (io.BytesIO(png.tobytes()), 'f.png'), 'camera_id': 'p1'},
                      content_type='multipart/form-data')
    assert res.status_code == 415
    assert jpeg_dimensions(_jpeg(64, 48)) == (64, 48)
    huge = bytearray(_jpeg(64, 48))
    sof = next(i for i in range(len(huge) - 1) if huge[i] == 0xFF and huge[i + 1] == 0xC0)
    huge[sof + 5:sof + 9] = (60000).to_bytes(2, "big") + (60000).to_bytes(2, "big")
    res = client.post('/api/stream_upload', data={'frame': (io.BytesIO(bytes(huge)), 'f.jpg'), 'camera_id': 'p1'},
                      content_type='multipart/form-data')
    assert res.status_code == 413


def test_push_to_a_network_camera_id_is_a_conflict(client):
    assert client.post('/api/add_camera', json={"camera_id": "lobby", "name": "Lobby", "source": "rtsp://127.0.0.1:1/x"}).status_code == 201
    res = client.post('/api/stream_upload', data={'frame': (io.BytesIO(_jpeg()), 'f.jpg'), 'camera_id': 'lobby'},
                      content_type='multipart/form-data')
    assert res.status_code == 409


def test_add_and_remove_camera_validation(client, tokens):
    bad = client.post('/api/add_camera', json={"camera_id": "x", "name": "<script>", "source": "0"})
    assert bad.status_code == 400
    bad = client.post('/api/add_camera', json={"camera_id": "x", "name": "X", "source": "/etc/passwd"})
    assert bad.status_code == 400
    assert client.post('/api/remove_camera', json={"camera_id": "../x"}).status_code == 400
    gone = client.post('/api/remove_camera', json={"camera_id": "nope"}).get_json()
    assert gone["revoked"] is True and gone["was_running"] is False


def test_slots_are_reused_after_devices_leave():
    for i in range(4):
        mcm.get_or_assign_zone(f"old_{i}")
    zone = mcm.get_or_assign_zone("new_phone", active_ids=["old_1", "old_2", "old_3"])
    assert zone["slot"] == "A"
    with pytest.raises(ValueError):
        mcm.get_or_assign_zone("another", active_ids=["new_phone", "old_1", "old_2", "old_3"])


class FakeWorker:
    def __init__(self, contract, live=True, zone=None):
        self.name = "Fake"
        self.zone = zone or {"slot": "A", "label": "A", "x": 0.0, "y": 0.0, "w": 0.5, "h": 0.5}
        self._contract = contract
        self._live = live

    def get_health(self):
        return {"status": "LIVE" if self._live else "STALE"}

    def get_latest_data(self):
        import copy
        return None, copy.deepcopy(self._contract)


def _contract(headcount=2, risk=0.0):
    return {
        "headcount": headcount,
        "risk_score_current": risk,
        "predicted_headcounts": {"30s": headcount, "60s": headcount, "120s": headcount},
        "tracks": [],
        "digital_twin_state": {"avatars": [
            {"avatar_id": i + 1, "position_twin_xz": [20.0 + 30 * i, 50.0], "velocity_vector": [1.0, 1.0]}
            for i in range(headcount)
        ]},
    }


def _manager_with(workers):
    m = mcm.MultiCameraManager.__new__(mcm.MultiCameraManager)
    m.lock = mcm.threading.Lock()
    m.workers = workers
    return m


def test_two_still_people_are_not_a_stampede():
    data = _manager_with({"cam": FakeWorker(_contract(headcount=2, risk=0.0))}).get_global_analytics()
    assert data["global_headcount"] == 2
    assert data["stampede_event"] is None
    assert data["evaluation_only"] is True


def test_motion_risk_raises_the_event():
    data = _manager_with({"cam": FakeWorker(_contract(headcount=5, risk=0.9))}).get_global_analytics()
    assert data["stampede_event"] == "STAMPEDE_A"


def test_stale_cameras_do_not_count():
    data = _manager_with({
        "live": FakeWorker(_contract(headcount=3)),
        "stale": FakeWorker(_contract(headcount=7, risk=0.9), live=False,
                            zone={"slot": "B", "label": "B", "x": 0.5, "y": 0.0, "w": 0.5, "h": 0.5}),
    }).get_global_analytics()
    assert data["global_headcount"] == 3
    assert data["stampede_event"] is None
    assert data["coverage"] == "partial"


def test_repeated_reads_do_not_change_results():
    worker = FakeWorker(_contract(headcount=2))
    m = _manager_with({"cam": worker})
    first = m.get_global_analytics()["digital_twin_avatars"]
    second = m.get_global_analytics()["digital_twin_avatars"]
    assert [a["velocity_vector"] for a in first] == [a["velocity_vector"] for a in second]
    assert worker._contract["digital_twin_state"]["avatars"][0]["velocity_vector"] == [1.0, 1.0]


def test_people_in_separate_tiles_are_not_merged():
    a = {"camera_id": "c1", "twin_x": 0.49, "twin_y": 0.2, "zone": {"x": 0.0, "y": 0.0, "w": 0.5, "h": 0.5}}
    b = {"camera_id": "c2", "twin_x": 0.51, "twin_y": 0.2, "zone": {"x": 0.5, "y": 0.0, "w": 0.5, "h": 0.5}}
    assert len(mcm.merge_duplicate_avatars([a, b])) == 2


def test_first_arrival_after_empty_frame_counts():
    from config import PredictionConfig, RiskConfig
    from prediction import CrowdAdvectionPredictor
    predictor = CrowdAdvectionPredictor(PredictionConfig(), RiskConfig())
    assert predictor.compute_net_flow_rate([]) == 0.0
    assert predictor.compute_net_flow_rate([{"track_id": 1}]) > 0


@pytest.fixture
def tokens(tmp_path, monkeypatch):
    import dashboard_server
    from camera_tokens import CameraTokens

    store = CameraTokens(str(tmp_path / "tokens.json"))
    monkeypatch.setattr(dashboard_server, "camera_tokens", store)
    return store


def _upload(client, cam_id, token=None):
    headers = {"X-Camera-Token": token} if token else {}
    return client.post(
        "/api/stream_upload",
        data={"frame": (io.BytesIO(_jpeg()), "f.jpg"), "camera_id": cam_id},
        headers=headers,
        content_type="multipart/form-data",
    )


def test_enrolled_camera_only_accepts_its_own_token(client, tokens, monkeypatch):
    import dashboard_server

    res = client.post("/api/enroll", json={"camera_id": "phone_a"})
    assert res.status_code == 201
    token = res.get_json()["token"]
    other = client.post("/api/enroll", json={"camera_id": "phone_b"}).get_json()["token"]

    assert _upload(client, "phone_a").status_code == 401
    assert _upload(client, "phone_a", other).status_code == 401
    assert _upload(client, "phone_a", token).status_code == 200

    # Tokens survive a restart (only hashes are stored).
    from camera_tokens import CameraTokens
    assert CameraTokens(tokens.path).check("phone_a", token)

    # With tokens required, an unenrolled id is refused too.
    monkeypatch.setattr(dashboard_server, "REQUIRE_CAMERA_TOKENS", True)
    assert _upload(client, "phone_c").status_code == 401
    assert client.post("/api/heartbeat", json={"camera_id": "phone_c"}).status_code == 401


def test_heartbeat_and_feed_say_when_a_camera_is_unknown(client, tokens):
    assert client.post("/api/heartbeat", json={"camera_id": "nobody"}).status_code == 404
    assert client.post("/api/heartbeat", json={"camera_id": "../x"}).status_code == 400
    assert client.get("/video_feed/nobody").status_code == 404


class SilentWorker:
    def __init__(self, camera_id, last_frame_time, push=True):
        import threading
        self.camera_id = camera_id
        self.last_frame_time = last_frame_time
        self.is_push_stream = push
        self.lock = threading.Lock()
        self.stopped = False

    def stop(self):
        self.stopped = True


def test_cleanup_only_removes_cameras_that_are_still_silent():
    now = time.time()
    fresh = SilentWorker("fresh", now - 1)
    silent = SilentWorker("silent", now - 60)
    camera_manager.workers.update({"fresh": fresh, "silent": silent})
    removed = camera_manager.remove_silent_workers(now)
    assert removed == [silent] and silent.stopped
    assert camera_manager.workers.get("fresh") is fresh and not fresh.stopped
    camera_manager.workers.pop("fresh")


def test_global_count_keeps_cameras_without_avatars():
    """One camera reports avatars, the other only a count: both must be in the total."""
    with_avatars = FakeWorker(_contract(headcount=2), zone={"slot": "A", "label": "A", "x": 0.0, "y": 0.0, "w": 0.5, "h": 0.5})
    count_only = _contract(headcount=3)
    count_only["digital_twin_state"] = {"avatars": []}
    count_only["predicted_headcounts"] = {"30s": 4, "60s": 5, "120s": 6}
    without = FakeWorker(count_only, zone={"slot": "B", "label": "B", "x": 0.5, "y": 0.0, "w": 0.5, "h": 0.5})
    camera_manager.workers.update({"a": with_avatars, "b": without})
    try:
        data = camera_manager.get_global_analytics()
    finally:
        camera_manager.workers.pop("a")
        camera_manager.workers.pop("b")
    assert data["global_headcount"] == 5
    assert data["predicted_headcounts"]["120s"] == 5 + 3  # only camera b forecasts growth


def test_people_counted_but_not_placed_as_avatars_stay_in_the_total():
    partial = _contract(headcount=2)
    partial["headcount"] = 5  # five detections, only two could be placed on the floor plan
    data = _manager_with({"cam": FakeWorker(partial)}).get_global_analytics()
    assert data["global_headcount"] == 5


def test_a_removed_camera_stays_out_while_its_sender_keeps_going(client, tokens):
    import dashboard_server

    token = client.post("/api/enroll", json={"camera_id": "phone_r"}).get_json()["token"]
    assert _upload(client, "phone_r", token).status_code == 200
    assert client.post("/api/remove_camera", json={"camera_id": "phone_r"}).get_json()["was_running"] is True
    refused = _upload(client, "phone_r", token)
    assert refused.status_code == 401 and refused.get_json()["error"] == "revoked"
    assert "phone_r" not in dashboard_server.camera_manager.workers
    # Even an unenrolled sender using that id is refused, until an operator enrolls it again.
    assert _upload(client, "phone_r").status_code == 401
    fresh = client.post("/api/enroll", json={"camera_id": "phone_r"}).get_json()["token"]
    assert _upload(client, "phone_r", fresh).status_code == 200
    inventory = {r["camera_id"]: r for r in client.get("/api/camera_tokens").get_json()}
    assert inventory["phone_r"]["revoked"] is False
    dashboard_server.camera_manager.remove_camera("phone_r")


def test_rotation_and_revocation_beat_the_seed_after_a_restart(tmp_path):
    from camera_tokens import CameraTokens

    path = str(tmp_path / "t.json")
    seeded = CameraTokens(path, seed="gate:seed-token,door:door-token")
    assert seeded.check("gate", "seed-token")
    new = seeded.enroll("gate")
    seeded.revoke("door")
    restarted = CameraTokens(path, seed="gate:seed-token,door:door-token")
    assert restarted.check("gate", new) and not restarted.check("gate", "seed-token")
    assert restarted.is_revoked("door") and not restarted.check("door", "door-token")


def test_a_failed_save_does_not_change_the_live_grant(tmp_path, monkeypatch):
    import camera_tokens
    from camera_tokens import CameraTokens

    store = CameraTokens(str(tmp_path / "t.json"), seed="cam:old")

    def broken(*a, **k):
        raise OSError("disk full")

    monkeypatch.setattr(camera_tokens.os, "replace", broken)
    with pytest.raises(OSError):
        store.enroll("cam")
    assert store.check("cam", "old")


def test_a_stale_feed_shows_no_signal_instead_of_the_last_picture():
    import dashboard_server

    class Worker:
        camera_id = "stale_cam"
        last_frame_time = time.time() - 60

        def state(self):
            return "capture_lost"

        def get_stream_frame_with_seq(self):
            return 1, np.zeros((10, 10, 3), np.uint8)

    worker = Worker()
    dashboard_server.camera_manager.workers["stale_cam"] = worker
    try:
        gen = dashboard_server.generate_camera_stream(worker)
        chunk = next(gen)
        assert chunk.startswith(b"--frame")
        img = cv2.imdecode(np.frombuffer(chunk.split(b"\r\n\r\n", 1)[1][:-2], np.uint8), cv2.IMREAD_COLOR)
        assert img.shape[:2] == (360, 640)
    finally:
        dashboard_server.camera_manager.workers.pop("stale_cam", None)


def test_capture_and_inference_freshness_are_judged_once_and_separately():
    worker = mcm.CameraWorker.__new__(mcm.CameraWorker)
    now = time.time()
    worker.lock = __import__("threading").Lock()
    worker.frame_arrival_times = worker.frame_processed_times = __import__("collections").deque()
    worker.frames_received = worker.frames_processed = worker.frames_dropped = 0
    worker.started_at, worker.last_frame_time, worker.last_processed_time = now, now, 0.0
    assert worker.state(now) == "starting"
    worker.last_processed_time = now
    assert worker.state(now) == "live" and worker.get_health()["status"] == "LIVE"
    # Frames keep arriving, inference stopped: stalled, and health and stream both say so.
    worker.last_processed_time = now - 10
    assert worker.state(now) == "inference_stalled"
    assert worker.get_health()["state"] == "inference_stalled" and worker.get_health()["status"] == "STALE"
    worker.last_frame_time = now - 10
    assert worker.state(now) == "capture_lost"
    worker.last_frame_time, worker.last_processed_time, worker.started_at = now, 0.0, now - 10
    assert worker.state(now) == "inference_stalled", "a first frame that never finishes is a stall"


def test_a_stalled_detector_is_labelled_on_the_live_picture():
    import dashboard_server

    class Worker:
        camera_id = "stalled_cam"
        last_frame_time = time.time()

        def state(self):
            return "inference_stalled"

        def get_stream_frame_with_seq(self):
            return 1, np.full((240, 320, 3), 200, np.uint8)

    worker = Worker()
    dashboard_server.camera_manager.workers["stalled_cam"] = worker
    try:
        chunk = next(dashboard_server.generate_camera_stream(worker))
        img = cv2.imdecode(np.frombuffer(chunk.split(b"\r\n\r\n", 1)[1][:-2], np.uint8), cv2.IMREAD_COLOR)
        assert img.shape[:2] == (240, 320) and img[32, 160, 2] > 100 > img[32, 160, 0], "red banner on top"
    finally:
        dashboard_server.camera_manager.workers.pop("stalled_cam", None)


def test_the_control_room_does_not_open_cameras_crowdvision_owns(client, monkeypatch):
    import dashboard_server

    monkeypatch.setattr(dashboard_server, "PULL_CAMERAS", False)
    res = client.post('/api/add_camera', json={"camera_id": "door", "name": "Door", "source": "rtsp://10.0.0.5/s1"})
    assert res.status_code == 409 and "CrowdVision" in res.get_json()["error"]
    monkeypatch.setattr(dashboard_server, "PULL_CAMERAS", True)
    monkeypatch.setattr(dashboard_server, "ALLOWED_STREAM_HOSTS", {"10.0.0.5"})
    res = client.post('/api/add_camera', json={"camera_id": "door", "name": "Door", "source": "rtsp://evil.example/s1"})
    assert res.status_code == 409 and "ALLOWED_STREAM_HOSTS" in res.get_json()["error"]
    assert "door" not in dashboard_server.camera_manager.workers


def test_slots_and_calibrations_live_in_the_state_dir_and_survive_a_restart(tmp_path, monkeypatch):
    import json

    import state_store

    bundled = tmp_path / "app-data"
    bundled.mkdir()
    (bundled / "camera_calibrations.json").write_text(json.dumps({"lobby": {
        "src_points": [[0, 0], [640, 0], [640, 480], [0, 480]], "dst_points": [[0, 0], [1, 0], [1, 1], [0, 1]]}}))
    monkeypatch.setattr(state_store, "BUNDLED_DIR", str(bundled))
    monkeypatch.setenv("CONTROL_ROOM_STATE_DIR", str(tmp_path / "volume"))

    # First start on the volume: the shipped calibration is copied there, not lost.
    path = state_store.state_file("camera_calibrations.json")
    assert path == str(tmp_path / "volume" / "camera_calibrations.json")
    import homography
    cal = homography.HomographyCalibrator(path)
    assert cal.is_calibrated("lobby")
    assert cal.set_calibration("door", [[0, 0], [10, 0], [10, 10], [0, 10]], [[0, 0], [1, 0], [1, 1], [0, 1]])
    assert homography.HomographyCalibrator(path).is_calibrated("door"), "a restart keeps the new calibration"

    # Slot assignments: saved on the volume and read back by a fresh process.
    slots = state_store.state_file("cctv_device_slots.json")
    monkeypatch.setattr(mcm, "_SLOT_REGISTRY_FILE", slots)
    mcm.get_or_assign_zone("gate")
    assert mcm._load_camera_zones()["gate"]["slot"] == mcm.CAMERA_ZONES["gate"]["slot"]

    # A damaged file is kept aside for recovery and never overwritten by an empty setup.
    open(slots, "w").write("{not json")
    assert mcm._load_camera_zones() == {}
    kept = [p for p in os.listdir(tmp_path / "volume") if p.startswith("cctv_device_slots.json.bad-")]
    assert kept and open(tmp_path / "volume" / kept[0]).read() == "{not json"
    open(path, "w").write("")
    assert homography.HomographyCalibrator(path).calibrations == {}
