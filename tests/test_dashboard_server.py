import io
import sys
import os
import pytest
import numpy as np
import cv2

# Add src to python path so imports resolve correctly
sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "src")))

from dashboard_server import app, camera_manager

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

def test_heartbeat_endpoint(client):
    """Test camera node heartbeat ping."""
    res = client.post('/api/heartbeat', json={"camera_id": "test_webcam_1"})
    assert res.status_code == 200
    assert res.get_json() == {"ok": True}

def test_add_camera_endpoint(client):
    """Test registration of a camera stream."""
    res = client.post('/api/add_camera', json={
        "camera_id": "cam_1",
        "name": "Camera 1 (Main Webcam)",
        "source": "0"
    })
    assert res.status_code == 200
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
        'camera_id': 'cam_1',
        'device_name': 'Pytest Node'
    }
    res = client.post('/api/stream_upload', data=data, content_type='multipart/form-data')
    assert res.status_code == 200
    data_res = res.get_json()
    assert data_res["success"] is True
    assert data_res["camera_id"] == "cam_1"
