"""T08: every stored sample has a stable observation key, episodes link to the samples that
opened and closed them, losses are counted, and recordings never drive live episodes.

The PostgreSQL cases run when TEST_POSTGRES=1 and DATABASE_URL points at a scratch database
(CI starts one). They drop nothing outside the test camera's rows.
"""

from __future__ import annotations

import asyncio
import os
import uuid
from datetime import UTC, datetime, timedelta

import pytest

from app.core.config import Settings
from app.services.storage_service import persistence_loop


class TickingPipeline:
    """Publishes a new frame each time it is read, like a live camera between persistence ticks."""

    def __init__(self, source_kind="device", people=10, camera_id="cam-obs"):
        self.camera_id = camera_id
        self.source_kind = source_kind
        self.people = people
        self.generation = uuid.uuid4().hex[:12]
        self.seq = 0

    def latest_analytics(self):
        self.seq += 1
        return {
            "camera_id": self.camera_id,
            "generation": self.generation,
            "seq": self.seq,
            "observation_key": f"{self.camera_id}:{self.generation}:{self.seq}",
            "timestamp": datetime.now(UTC).timestamp(),
            "people_count": self.people,
            "density_score": 0.5,
            "average_density": 0.1,
            "max_density": 0.9,
        }

    def snapshot_status(self):
        return {"fps": 5.0, "source_kind": self.source_kind}


class StubStorage:
    def __init__(self, fail_first=0):
        self.settings = Settings(analytics_persist_interval=1, target_fps=100, alert_people_threshold=6)
        self.observations = {}
        self.fail_first = fail_first
        self.calls = []

    async def cache_latest(self, payload):
        pass

    async def open_alert_cameras(self):
        return set()

    def exceeds_alert_threshold(self, payload):
        return payload["people_count"] >= 6

    def below_rearm_threshold(self, payload):
        return payload["people_count"] < 5

    async def save_sample(self, payload, transition=None):
        self.calls.append((payload["observation_key"], transition))
        return len(self.calls) > self.fail_first


async def _run(manager, storage, seconds):
    stop = asyncio.Event()
    task = asyncio.create_task(persistence_loop(manager, storage, stop))
    await asyncio.sleep(seconds)
    stop.set()
    await task


@pytest.mark.asyncio
async def test_recordings_are_stored_but_never_open_a_live_episode():
    manager = type("M", (), {"_pipelines": {"cam-obs": TickingPipeline(source_kind="file")}})()
    storage = StubStorage()
    await _run(manager, storage, 1.3)
    assert storage.calls and all(transition is None for _, transition in storage.calls)


@pytest.mark.asyncio
async def test_samples_overwritten_while_writes_fail_are_counted_as_lost():
    pipeline = TickingPipeline()
    manager = type("M", (), {"_pipelines": {"cam-obs": pipeline}})()
    storage = StubStorage(fail_first=2)
    await _run(manager, storage, 2.3)
    stats = storage.observations["cam-obs"]
    # Each attempt is on a newer frame: the first two never landed, the third opened the episode.
    assert [t for _, t in storage.calls[:3]] == ["open", "open", "open"]
    assert stats["lost"] == 2 and stats["saved"] == len(storage.calls) - 2
    assert stats["generation"] == pipeline.generation and stats["processed"] == pipeline.seq


# --------------------------------------------------------------------------- #
# Real PostgreSQL
# --------------------------------------------------------------------------- #
pg = pytest.mark.skipif(os.environ.get("TEST_POSTGRES") != "1", reason="set TEST_POSTGRES=1 with a scratch DATABASE_URL")


@pytest.fixture
async def db():
    from sqlalchemy import delete

    from app.database import models
    from app.database.session import SessionLocal, engine, init_db
    from app.services.storage_service import StorageService

    await init_db()
    cam = f"obs-{uuid.uuid4().hex[:8]}"
    storage = StorageService(Settings(alert_people_threshold=6))
    assert await storage.upsert_camera({"camera_id": cam, "name": cam, "source": "0", "enabled": True})
    yield storage, cam
    async with SessionLocal() as session:
        await session.execute(delete(models.Camera).where(models.Camera.camera_id == cam))
        await session.commit()
    await engine.dispose()


def _payload(cam, seq, people=10, generation="gen1"):
    return {
        "camera_id": cam,
        "generation": generation,
        "seq": seq,
        "observation_key": f"{cam}:{generation}:{seq}",
        "timestamp": datetime.now(UTC).timestamp(),
        "people_count": people,
        "density_score": 0.5,
        "average_density": 0.1,
        "max_density": 0.9,
    }


async def _rows(cam):
    from sqlalchemy import select

    from app.database import models
    from app.database.session import SessionLocal

    async with SessionLocal() as session:
        samples = (await session.scalars(select(models.FrameAnalytics).where(models.FrameAnalytics.camera_id == cam))).all()
        alerts = (await session.scalars(select(models.Alert).where(models.Alert.camera_id == cam))).all()
    return samples, alerts


@pg
@pytest.mark.asyncio
async def test_retry_after_a_commit_whose_answer_was_lost_stores_once(db, monkeypatch):
    from sqlalchemy.ext.asyncio import AsyncSession

    storage, cam = db
    real_commit = AsyncSession.commit
    lost = {"done": False}

    async def commit_then_drop(self):
        await real_commit(self)
        if not lost["done"]:
            lost["done"] = True
            raise ConnectionError("connection dropped after COMMIT")

    monkeypatch.setattr(AsyncSession, "commit", commit_then_drop)
    payload = _payload(cam, 1)
    assert await storage.save_sample(payload, "open") is False  # the caller can not know it landed
    storage._db_ok = True  # noqa: SLF001 - skip the retry back-off
    assert await storage.save_sample(payload, "open") is True

    samples, alerts = await _rows(cam)
    assert [s.observation_key for s in samples] == [payload["observation_key"]]
    assert [a.opened_observation for a in alerts] == [payload["observation_key"]]


@pg
@pytest.mark.asyncio
async def test_a_replay_after_restart_does_not_duplicate_the_sample_or_episode(db):
    from app.services.storage_service import StorageService

    storage, cam = db
    payload = _payload(cam, 1)
    assert await storage.save_sample(payload, "open")
    restarted = StorageService(Settings(alert_people_threshold=6))
    assert await restarted.save_sample(payload, "open")
    samples, alerts = await _rows(cam)
    assert len(samples) == 1 and len(alerts) == 1


@pg
@pytest.mark.asyncio
async def test_a_failed_close_stores_neither_and_the_retry_stores_both(db, monkeypatch):
    from sqlalchemy.ext.asyncio import AsyncSession

    storage, cam = db
    assert await storage.save_sample(_payload(cam, 1), "open")
    real_commit = AsyncSession.commit
    failed = {"done": False}

    async def fail_once(self):
        if not failed["done"]:
            failed["done"] = True
            raise ConnectionError("connection dropped before COMMIT")
        await real_commit(self)

    monkeypatch.setattr(AsyncSession, "commit", fail_once)
    closing = _payload(cam, 2, people=1)
    assert await storage.save_sample(closing, "close") is False
    samples, alerts = await _rows(cam)
    assert len(samples) == 1 and alerts[0].cleared_at is None

    storage._db_ok = True  # noqa: SLF001
    assert await storage.save_sample(closing, "close")
    samples, alerts = await _rows(cam)
    assert len(samples) == 2
    assert alerts[0].cleared_at is not None and alerts[0].closed_observation == closing["observation_key"]


@pg
@pytest.mark.asyncio
async def test_recorded_samples_are_kept_out_of_live_episodes(db):
    storage, cam = db
    manager = type("M", (), {"_pipelines": {cam: TickingPipeline(source_kind="file", camera_id=cam)}})()
    storage.settings = Settings(analytics_persist_interval=1, target_fps=100, alert_people_threshold=6)
    await _run(manager, storage, 1.3)
    samples, alerts = await _rows(cam)
    assert samples and all(s.source_kind == "file" for s in samples)
    assert alerts == []


@pg
@pytest.mark.asyncio
async def test_retention_deletes_old_history_but_never_an_open_episode(db):
    from sqlalchemy import update

    from app.database import models
    from app.database.session import SessionLocal

    storage, cam = db
    assert await storage.purge_history() is None  # no approved period: keep everything
    assert await storage.save_sample(_payload(cam, 1), "open")
    assert await storage.save_sample(_payload(cam, 2), None)
    old = datetime.now(UTC) - timedelta(days=40)
    async with SessionLocal() as session:
        await session.execute(update(models.FrameAnalytics).where(models.FrameAnalytics.camera_id == cam).values(timestamp=old))
        await session.execute(update(models.Alert).where(models.Alert.camera_id == cam).values(timestamp=old))
        await session.commit()
    storage.settings = Settings(alert_people_threshold=6, analytics_retention_days=30)
    assert await storage.purge_history() >= 2
    samples, alerts = await _rows(cam)
    assert samples == [] and len(alerts) == 1 and alerts[0].cleared_at is None


@pytest.mark.asyncio
async def test_heatmap_count_and_picture_come_from_the_same_frame():
    import threading
    import time

    from fastapi import HTTPException

    from app.api.stream import latest_heatmap
    from app.services.stream_service import CameraPipeline

    p = CameraPipeline.__new__(CameraPipeline)
    p.settings = Settings()
    p.camera_id = "cam-obs"
    p._lock = threading.Lock()
    p._thread = type("T", (), {"is_alive": lambda self: True})()
    now = time.time()
    p._started_at, p._last_capture_at, p._last_processed_at, p._last_error = now, now, now, None
    p.source_kind, p._connected, p._fps, p._last_frame_at = "device", True, 5.0, now
    p.detector = type("D", (), {"model_name": "stub"})()
    p.source_fingerprint = "f" * 16
    p._latest = {"camera_id": "cam-obs", "timestamp": now, "people_count": 7, "max_density": 0.4,
                 "observation_key": "cam-obs:g:41"}
    p._overlay_jpeg, p._raw_jpeg = b"overlay-41", b"raw-41"

    latest, overlay, raw = p.latest_frame()
    assert (latest["observation_key"], overlay, raw) == ("cam-obs:g:41", b"overlay-41", b"raw-41")

    manager = type("M", (), {"get_optional": lambda self, cam: p})()
    out = await latest_heatmap(camera_id="cam-obs", manager=manager)
    assert out.observation_key == "cam-obs:g:41" and out.people_count == 7

    p._last_capture_at = now - 60  # capture stalled: the last picture is not served as current
    with pytest.raises(HTTPException) as stale:
        await latest_heatmap(camera_id="cam-obs", manager=manager)
    assert stale.value.status_code == 409 and "capture_lost" in stale.value.detail


def test_source_fingerprint_names_the_stream_not_its_password():
    from app.services.stream_service import source_fingerprint

    a = source_fingerprint("rtsp://user:old@10.0.0.5/stream1")
    assert a == source_fingerprint(" rtsp://user:new@10.0.0.5/stream1 ")
    assert a != source_fingerprint("rtsp://user:old@10.0.0.6/stream1")
    assert source_fingerprint("0") != source_fingerprint("1") and len(a) == 16


@pytest.mark.asyncio
async def test_a_frame_in_flight_when_its_camera_is_removed_does_not_bring_it_back():
    pipeline = TickingPipeline()
    manager = type("M", (), {"_pipelines": {"cam-obs": pipeline}})()
    storage = StubStorage()
    dropped = []

    async def save_while_removed(payload, transition=None):
        manager._pipelines.pop("cam-obs", None)  # the operator removes it mid-write
        storage.calls.append((payload["observation_key"], transition))
        return True

    async def drop_cached_latest(cam):
        dropped.append(cam)

    storage.save_sample = save_while_removed
    storage.drop_cached_latest = drop_cached_latest
    await _run(manager, storage, 1.3)
    assert len(storage.calls) == 1 and dropped == ["cam-obs"]
