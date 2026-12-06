"""Camera lifecycle, source policy, freshness state and persistence dedupe.

These use stand-in pipelines so they run without a camera or model weights.
"""

from __future__ import annotations

import asyncio
import time

import pytest

from app.core.config import Settings
from app.services import camera_service
from app.services.camera_service import CameraManager, InvalidSource, validate_source
from app.services.storage_service import persistence_loop
from app.services.stream_service import CameraPipeline, source_kind


@pytest.fixture
def settings(tmp_path):
    (tmp_path / "clip.mp4").write_bytes(b"not really a video")
    return Settings(media_roots=[str(tmp_path)], max_cameras=2, stale_after_seconds=5)


def test_source_policy(settings, tmp_path):
    assert validate_source("0", settings) == "0"
    assert validate_source("rtsp://cam.local/stream", settings).startswith("rtsp://")
    assert validate_source("clip.mp4", settings) == str((tmp_path / "clip.mp4").resolve())
    for bad in ["", "ftp://x/y", "/etc/passwd", "../outside.mp4", "missing.mp4"]:
        with pytest.raises(InvalidSource):
            validate_source(bad, settings)


def test_source_kind_labels():
    assert source_kind("0") == "device"
    assert source_kind("rtsp://x") == "network"
    assert source_kind("/data/clip.mp4") == "file"


class FakePipeline:
    def __init__(self, camera_id, source, settings, crowd_thresholds=None):
        if source == "bad":
            raise RuntimeError("model failed to load")
        self.camera_id, self.source, self.stopped = camera_id, source, False

    def start(self):
        pass

    def stop(self):
        self.stopped = True


def test_failed_replacement_keeps_the_running_feed(monkeypatch, settings):
    monkeypatch.setattr(camera_service, "CameraPipeline", FakePipeline)
    manager = CameraManager(settings)
    original = manager.add("cam-1", "0")
    with pytest.raises(RuntimeError):
        manager.add("cam-1", "bad")
    assert manager.get("cam-1") is original
    assert not original.stopped

    replacement = manager.add("cam-1", "1")
    assert original.stopped and manager.get("cam-1") is replacement


def test_replacing_does_not_count_against_the_limit(monkeypatch, settings):
    monkeypatch.setattr(camera_service, "CameraPipeline", FakePipeline)
    manager = CameraManager(settings)
    manager.add("a", "0")
    manager.add("b", "1")
    manager.add("b", "2")
    with pytest.raises(camera_service.CameraLimitReached):
        manager.add("c", "3")


def _bare_pipeline(settings, **attrs):
    p = CameraPipeline.__new__(CameraPipeline)
    p.settings = settings
    p._thread = type("T", (), {"is_alive": lambda self: True})()
    defaults = {"_started_at": time.time(), "_last_capture_at": None,
                "_last_processed_at": None, "_last_error": None}
    for k, v in {**defaults, **attrs}.items():
        setattr(p, k, v)
    return p


def test_state_separates_capture_and_inference(settings):
    now = time.time()
    assert _bare_pipeline(settings)._state(now) == "starting"
    assert _bare_pipeline(settings, _started_at=now - 10)._state(now) == "source_unavailable"
    assert _bare_pipeline(settings, _last_capture_at=now - 10, _last_processed_at=now - 10)._state(now) == "capture_lost"
    assert (
        _bare_pipeline(settings, _last_capture_at=now, _last_processed_at=now - 10, _last_error="boom")._state(now)
        == "inference_failed"
    )
    assert _bare_pipeline(settings, _last_capture_at=now, _last_processed_at=now)._state(now) == "streaming"


class FrozenPipeline:
    def latest_analytics(self):
        return {"camera_id": "cam-1", "timestamp": 1.0, "people_count": 999, "max_density": 1.0}

    def snapshot_status(self):
        return {"fps": 0.0}


class CountingStorage:
    def __init__(self):
        self.settings = Settings(analytics_persist_interval=1, target_fps=100)
        self.saved = 0
        self.alerts = 0

    async def save_analytics(self, payload):
        self.saved += 1
        return True

    async def open_alert_cameras(self):
        return set()

    async def close_alert_episode(self, camera_id):
        return True

    def exceeds_alert_threshold(self, payload):
        return True

    def below_rearm_threshold(self, payload):
        return False

    async def maybe_raise_alert(self, payload):
        self.alerts += 1
        return object()


@pytest.mark.asyncio
async def test_frozen_feed_is_stored_once_and_alerts_once():
    manager = type("M", (), {"_pipelines": {"cam-1": FrozenPipeline()}})()
    storage = CountingStorage()
    stop = asyncio.Event()
    task = asyncio.create_task(persistence_loop(manager, storage, stop))
    await asyncio.sleep(1.3)  # at least two loop iterations
    stop.set()
    await task
    assert storage.saved == 1
    assert storage.alerts == 1


class LabelledPipeline:
    def __init__(self, state):
        self.state = state

    def current_analytics(self):
        return {"camera_id": "cam-1", "people_count": 4, "state": self.state, "source_kind": "device",
                "stale": self.state != "streaming"}


class CacheOnlyStorage:
    async def get_cached_latest(self, camera_id):
        return {"camera_id": camera_id, "people_count": 7, "timestamp": 1.0}


@pytest.mark.asyncio
async def test_current_analytics_says_when_data_is_not_current():
    from fastapi import HTTPException

    from app.api.analytics import current_analytics

    def manager_with(pipeline):
        return type("M", (), {"get_optional": lambda self, cid: pipeline})()

    live = await current_analytics("cam-1", False, manager_with(LabelledPipeline("streaming")), CacheOnlyStorage())
    assert live["stale"] is False and live["source_kind"] == "device"

    lost = await current_analytics("cam-1", False, manager_with(LabelledPipeline("capture_lost")), CacheOnlyStorage())
    assert lost["stale"] is True
    with pytest.raises(HTTPException) as refused:
        await current_analytics("cam-1", True, manager_with(LabelledPipeline("capture_lost")), CacheOnlyStorage())
    assert refused.value.status_code == 409

    # A removed camera's cached reading is labelled as not running, and refused when fresh data is asked for.
    cached = await current_analytics("cam-1", False, manager_with(None), CacheOnlyStorage())
    assert cached["state"] == "not_running" and cached["stale"] is True
    with pytest.raises(HTTPException):
        await current_analytics("cam-1", True, manager_with(None), CacheOnlyStorage())


class StagedPipeline:
    """Stands in for a pipeline whose source either streams or never delivers a frame."""

    def __init__(self, camera_id, source, settings, crowd_thresholds=None):
        self.camera_id, self.source, self.stopped = camera_id, source, False
        self.thresholds = crowd_thresholds
        self.running = True

    def start(self):
        pass

    def stop(self):
        self.stopped, self.running = True, False

    def set_thresholds(self, thresholds):
        self.thresholds = thresholds

    def snapshot_status(self):
        state = "source_unavailable" if self.source == "9" else "streaming"
        return {"camera_id": self.camera_id, "running": self.running, "connected": state == "streaming",
                "fps": 1.0, "people_count": 0, "state": state, "source_kind": "device"}


class NoDbStorage:
    def __init__(self):
        self.saved = []

    async def upsert_camera(self, data):
        self.saved.append(data)
        return False


@pytest.mark.asyncio
async def test_unreachable_replacement_keeps_the_good_feed(monkeypatch, settings):
    from fastapi import HTTPException

    from app.api.camera import add_camera
    from app.database.schemas import CameraCreate

    monkeypatch.setattr(camera_service, "CameraPipeline", StagedPipeline)
    settings.replace_ready_seconds = 0.3
    manager = CameraManager(settings)
    good = manager.add("cam-1", "0")

    with pytest.raises(HTTPException) as refused:
        await add_camera(CameraCreate(camera_id="cam-1", name="x", source="9"), manager, NoDbStorage())
    assert refused.value.status_code == 503
    assert manager.get("cam-1") is good and not good.stopped

    # Same source: thresholds change in place and the source is not reopened.
    storage = NoDbStorage()
    out = await add_camera(
        CameraCreate(camera_id="cam-1", name="x", source="0", crowd_overcrowded_threshold=30), manager, storage
    )
    assert manager.get("cam-1") is good and good.thresholds["overcrowded"] == 30
    assert out.persisted is False and storage.saved[0]["crowd_thresholds"]["overcrowded"] == 30

    # A source that streams takes over and the old one stops.
    await add_camera(CameraCreate(camera_id="cam-1", name="x", source="1"), manager, NoDbStorage())
    assert manager.get("cam-1").source == "1" and good.stopped


def test_migrations_add_missing_columns_once():
    from sqlalchemy import create_engine, inspect, text

    from app.database.migrations import MIGRATIONS, migrate

    engine = create_engine("sqlite://")
    with engine.begin() as conn:
        conn.execute(text("CREATE TABLE cameras (id INTEGER PRIMARY KEY, camera_id TEXT)"))
        conn.execute(text("CREATE TABLE alerts (id INTEGER PRIMARY KEY, camera_id TEXT)"))
        assert migrate(conn) == [v for v, *_ in MIGRATIONS]
        assert "crowd_thresholds" in {c["name"] for c in inspect(conn).get_columns("cameras")}
        assert "cleared_at" in {c["name"] for c in inspect(conn).get_columns("alerts")}
        assert migrate(conn) == []


class FlakyStorage(CountingStorage):
    """First write fails; an alert episode is already open from before a restart."""

    def __init__(self):
        super().__init__()
        self.attempts = 0

    async def save_analytics(self, payload):
        self.attempts += 1
        if self.attempts == 1:
            return False
        self.saved += 1
        return True

    async def open_alert_cameras(self):
        return {"cam-1"}


@pytest.mark.asyncio
async def test_failed_write_is_retried_and_open_episode_is_not_alerted_again():
    manager = type("M", (), {"_pipelines": {"cam-1": FrozenPipeline()}})()
    storage = FlakyStorage()
    stop = asyncio.Event()
    task = asyncio.create_task(persistence_loop(manager, storage, stop))
    await asyncio.sleep(2.3)
    stop.set()
    await task
    assert storage.attempts == 2 and storage.saved == 1
    assert storage.alerts == 0


def test_alerts_use_people_count_not_display_density():
    from app.services.storage_service import StorageService

    storage = StorageService(Settings(alert_people_threshold=6))
    assert not storage.exceeds_alert_threshold({"people_count": 3, "max_density": 1.0})
    assert storage.exceeds_alert_threshold({"people_count": 6, "max_density": 0.1})
