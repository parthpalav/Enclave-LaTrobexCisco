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


def test_stream_hosts_and_credentials(settings):
    from app.services.camera_service import redact_source

    settings.allowed_stream_hosts = ["10.0.0.5"]
    assert validate_source("rtsp://user:pw@10.0.0.5/s", settings)
    with pytest.raises(InvalidSource):
        validate_source("rtsp://evil.example/s", settings)
    assert redact_source("rtsp://user:pw@10.0.0.5:554/s") == "rtsp://***@10.0.0.5:554/s"
    assert redact_source("0") == "0"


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
    # Frames keep arriving but inference stopped without an error: a stall, never "starting".
    stalled = _bare_pipeline(settings, _last_capture_at=now, _last_processed_at=now - 10)
    assert stalled._state(now) == "inference_stalled"
    first_frame_hung = _bare_pipeline(settings, _started_at=now - 10, _last_capture_at=now)
    assert first_frame_hung._state(now) == "inference_stalled"


class FrozenPipeline:
    def latest_analytics(self):
        return {"camera_id": "cam-1", "timestamp": 1.0, "people_count": 999, "max_density": 1.0}

    def snapshot_status(self):
        return {"fps": 0.0, "source_kind": "device"}


class CountingStorage:
    def __init__(self):
        self.settings = Settings(analytics_persist_interval=1, target_fps=100)
        self.observations = {}
        self.saved = 0
        self.alerts = 0
        self.cached = 0

    async def cache_latest(self, payload):
        self.cached += 1

    async def save_sample(self, payload, transition=None):
        self.saved += 1
        self.alerts += transition == "open"
        return True

    async def open_alert_cameras(self):
        return set()

    def exceeds_alert_threshold(self, payload):
        return True

    def below_rearm_threshold(self, payload):
        return False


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
        conn.execute(text("CREATE TABLE frame_analytics (id INTEGER PRIMARY KEY, camera_id TEXT)"))
        assert migrate(conn) == [v for v, *_ in MIGRATIONS]
        assert "crowd_thresholds" in {c["name"] for c in inspect(conn).get_columns("cameras")}
        assert "cleared_at" in {c["name"] for c in inspect(conn).get_columns("alerts")}
        assert "source_kind" in {c["name"] for c in inspect(conn).get_columns("frame_analytics")}
        assert migrate(conn) == []


class FlakyStorage(CountingStorage):
    """First write fails; an alert episode is already open from before a restart."""

    def __init__(self):
        super().__init__()
        self.attempts = 0

    async def save_sample(self, payload, transition=None):
        self.attempts += 1
        if self.attempts == 1:
            return False
        return await super().save_sample(payload, transition)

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


async def _run_loop(manager, storage, seconds):
    stop = asyncio.Event()
    task = asyncio.create_task(persistence_loop(manager, storage, stop))
    await asyncio.sleep(seconds)
    stop.set()
    await task


class AlertWriteFails(CountingStorage):
    """The frame whose alert is opened fails once; the sample must not be marked done without it."""

    def __init__(self):
        super().__init__()
        self.calls = []

    async def save_sample(self, payload, transition=None):
        self.calls.append(transition)
        if len(self.calls) == 1:
            return False
        return await super().save_sample(payload, transition)


@pytest.mark.asyncio
async def test_a_failed_alert_change_retries_the_same_frame_with_it():
    manager = type("M", (), {"_pipelines": {"cam-1": FrozenPipeline()}})()
    storage = AlertWriteFails()
    await _run_loop(manager, storage, 2.3)
    assert storage.calls == ["open", "open"]
    assert storage.saved == 1 and storage.alerts == 1


class EpisodesUnknown(CountingStorage):
    """The database can not say which episodes are open yet; nothing is saved until it can."""

    def __init__(self):
        super().__init__()
        self.asks = 0

    async def open_alert_cameras(self):
        self.asks += 1
        return None if self.asks == 1 else {"cam-1"}


@pytest.mark.asyncio
async def test_open_episodes_are_known_before_any_alert_is_decided():
    manager = type("M", (), {"_pipelines": {"cam-1": FrozenPipeline()}})()
    storage = EpisodesUnknown()
    await _run_loop(manager, storage, 2.3)
    assert storage.cached == 1  # first pass only refreshed the cache
    assert storage.saved == 1 and storage.alerts == 0  # the open episode was not alerted again


def _create(cam="cam-1", source="0", **kw):
    from app.database.schemas import CameraCreate

    return CameraCreate(camera_id=cam, name="x", source=source, **kw)


class SlowPipeline(StagedPipeline):
    """Streams only once released, so a request can be caught while it waits."""

    gate: asyncio.Event | None = None

    def snapshot_status(self):
        status = super().snapshot_status()
        if self.gate is not None and not self.gate.is_set():
            status["state"] = "starting"
        return status


class RecordingStorage(NoDbStorage):
    def __init__(self):
        super().__init__()
        self.enabled = {}
        self.pending = {}

    async def upsert_camera(self, data):
        self.saved.append(data)
        self.enabled[data["camera_id"]] = data["enabled"]
        return True

    async def set_camera_enabled(self, camera_id, enabled):
        self.enabled[camera_id] = enabled
        return True

    def has_pending(self, camera_id):
        return False

    async def drop_cached_latest(self, camera_id):
        pass


@pytest.mark.asyncio
async def test_removal_beats_a_replacement_that_started_earlier(monkeypatch, settings):
    from fastapi import HTTPException

    from app.api.camera import add_camera, remove_camera

    monkeypatch.setattr(camera_service, "CameraPipeline", SlowPipeline)
    SlowPipeline.gate = asyncio.Event()
    settings.replace_ready_seconds = 5
    manager = CameraManager(settings)
    manager.add("cam-1", "0")
    storage = RecordingStorage()

    replace = asyncio.create_task(add_camera(_create(source="1"), manager, storage))
    await asyncio.sleep(0.1)
    await remove_camera(type("R", (), {"camera_id": "cam-1"})(), manager, storage)
    SlowPipeline.gate.set()
    with pytest.raises(HTTPException) as lost:
        await replace
    assert lost.value.status_code == 409
    assert manager.get_optional("cam-1") is None
    assert storage.enabled["cam-1"] is False and storage.saved == []
    assert manager._staged == {}  # the candidate was stopped and its slot freed


@pytest.mark.asyncio
async def test_the_later_of_two_replacements_wins_and_a_cancelled_one_leaves_nothing(
    monkeypatch, settings
):
    from fastapi import HTTPException

    from app.api.camera import add_camera

    monkeypatch.setattr(camera_service, "CameraPipeline", SlowPipeline)
    SlowPipeline.gate = asyncio.Event()
    settings.replace_ready_seconds = 5
    manager = CameraManager(settings)
    manager.add("cam-1", "0")
    storage = RecordingStorage()

    first = asyncio.create_task(add_camera(_create(source="1"), manager, storage))
    await asyncio.sleep(0.05)
    second = asyncio.create_task(add_camera(_create(source="2"), manager, storage))
    await asyncio.sleep(0.05)
    SlowPipeline.gate.set()
    await second
    with pytest.raises(HTTPException):
        await first
    assert manager.get("cam-1").source == "2"
    assert [d["source"] for d in storage.saved] == ["2"]

    SlowPipeline.gate = asyncio.Event()
    cancelled = asyncio.create_task(add_camera(_create(source="3"), manager, storage))
    await asyncio.sleep(0.05)
    staged = next(iter(manager._staged))
    cancelled.cancel()
    with pytest.raises(asyncio.CancelledError):
        await cancelled
    assert manager._staged == {} and staged is not None
    assert manager.get("cam-1").source == "2"


class OutageStorage:
    """A database that is down at boot and comes back later."""

    def __init__(self, saved):
        self._redis = object()
        self.schema_ready = False
        self.cameras_restored = False
        self.pending = {}
        self._db_ok = False
        self.saved_rows = saved
        self.writes = []
        self.required = set()
        self.restore_errors = {}

    async def connect_redis(self):
        pass

    def _note_db_error(self, exc):
        self._db_ok = False

    async def list_cameras(self, strict=False):
        return self.saved_rows

    async def upsert_camera(self, data):
        self.writes.append(data)
        self.pending.pop(data["camera_id"], None)
        return True

    async def set_camera_enabled(self, camera_id, enabled):
        self.writes.append((camera_id, enabled))
        self.pending.pop(camera_id, None)
        return True


@pytest.mark.asyncio
async def test_saved_cameras_come_back_when_the_database_returns(monkeypatch, settings):
    from app.database import session
    from app.services.storage_service import reconcile

    monkeypatch.setattr(camera_service, "CameraPipeline", StagedPipeline)
    db_up = False

    async def init_db():
        if not db_up:
            raise ConnectionError("postgres is down")

    monkeypatch.setattr(session, "init_db", init_db)
    row = type("Cam", (), {"enabled": True, "source": "0", "crowd_thresholds": {"crowded": 9}})
    rows = [type("A", (row,), {"camera_id": "cam-a"}), type("B", (row,), {"camera_id": "cam-b"})]
    storage = OutageStorage(rows)
    manager = CameraManager(settings)

    assert await reconcile(manager, storage) is False
    assert manager.list_ids() == []
    # An operator retires cam-b while the database is down; that must survive the recovery.
    manager.begin("cam-b")
    storage.pending["cam-b"] = False

    db_up = True
    assert await reconcile(manager, storage) is True
    assert manager.list_ids() == ["cam-a"]
    assert manager.get("cam-a").thresholds == {"crowded": 9}
    assert ("cam-b", False) in storage.writes
    assert await reconcile(manager, storage) is True and manager.list_ids() == ["cam-a"]


@pytest.mark.asyncio
async def test_a_retirement_made_while_the_database_is_down_survives_a_restart(tmp_path):
    from app.core.config import Settings
    from app.services.storage_service import StorageService

    settings = Settings(camera_intent_file=str(tmp_path / "intents.json"))
    first = StorageService(settings)
    first._note_db_error(ConnectionError("postgres is down"))  # noqa: SLF001
    assert await first.set_camera_enabled("cam-b", False) is False
    # The process dies here. A new one reads the retirement back before it restores any camera.
    second = StorageService(settings)
    assert second.pending == {"cam-b": False}
    assert not second.ready


@pytest.mark.asyncio
async def test_a_source_missing_at_boot_is_retried_and_readiness_waits_for_frames(monkeypatch, settings, tmp_path):
    from app.database import session
    from app.services.storage_service import camera_readiness, reconcile

    monkeypatch.setattr(camera_service, "CameraPipeline", StagedPipeline)

    async def init_db():
        return None

    monkeypatch.setattr(session, "init_db", init_db)
    clip = tmp_path / "late.mp4"
    row = type("Cam", (), {"camera_id": "cam-a", "enabled": True, "source": str(clip), "crowd_thresholds": None})
    storage = OutageStorage([row])
    manager = CameraManager(settings)

    assert await reconcile(manager, storage) is True
    assert manager.list_ids() == []
    assert "cam-a" in storage.restore_errors
    assert camera_readiness(manager, storage) == {"cam-a": "not_started"}

    clip.write_bytes(b"now it exists")
    assert await reconcile(manager, storage) is True
    assert manager.list_ids() == ["cam-a"]
    assert storage.restore_errors == {}
    assert camera_readiness(manager, storage)["cam-a"] != "not_started"
