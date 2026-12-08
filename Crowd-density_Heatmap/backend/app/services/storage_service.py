"""Persistence + caching service.

Writes analytics/alerts to PostgreSQL and mirrors the latest analytics into
Redis for fast cross-process reads. Raw CCTV frames are never persisted unless
``store_raw_video`` is explicitly enabled.

The database is **optional**: if it is unavailable (e.g. running the engine on a
laptop with no PostgreSQL), persistence self-disables after one warning and the
live pipeline — detection, tracking, heatmap, in-memory analytics — keeps
working. Nothing here ever raises up into an API request.
"""

from __future__ import annotations

import asyncio
import json
import os
import time
from datetime import UTC, datetime, timedelta

from sqlalchemy import delete, select, update

from app.core.config import Settings, get_settings
from app.core.logger import get_logger
from app.database import models
from app.database.session import SessionLocal
from app.services.camera_service import CameraManager

logger = get_logger(__name__)

DB_RETRY_SECONDS = 30.0


class StorageUnavailable(Exception):
    """The database was reachable a moment ago but this read failed."""


class StorageService:
    """Async persistence for analytics, alerts and the latest-analytics cache."""

    def __init__(self, settings: Settings | None = None):
        self.settings = settings or get_settings()
        self._redis = None
        # Database availability — flips to False on the first connection error so
        # we stop hammering a DB that isn't there (and stop flooding the logs).
        self._db_ok = True
        self._db_warned = False
        self.write_failures = 0  # analytics rows that could not be written (reported by /health)
        # Per camera: the persistence loop keeps one sample per period on purpose. "lost" counts
        # samples it tried to store that were overwritten by a newer frame before a write landed.
        self.observations: dict[str, dict] = {}
        self._redis_warned = False
        # Camera changes the database has not recorded yet: camera id -> record to upsert,
        # or False to disable. Saved by reconcile() once the database answers.
        # Kept on disk as well, so a restart before the database returns still honours them.
        self.pending: dict[str, dict | bool] = self._load_pending()
        self.schema_ready = False
        self.cameras_restored = False
        # Enabled saved cameras that must be streaming for the engine to be ready, and why any
        # is not.
        self.required: set[str] = set()
        self.restore_errors: dict[str, str] = {}

    # ------------------------------------------------------------------ #
    # Availability helpers
    # ------------------------------------------------------------------ #
    def _note_db_error(self, exc: Exception) -> None:
        self._db_ok = False
        self._db_failed_at = time.monotonic()
        if not self._db_warned:
            logger.warning(
                "Database unavailable (%s). Analytics are not being saved; the live "
                "heatmap keeps working and storage retries every %.0fs.",
                exc,
                DB_RETRY_SECONDS,
            )
            self._db_warned = True

    def _db_available(self) -> bool:
        """A failure pauses writes, then storage retries instead of staying off for good."""
        if self._db_ok:
            return True
        if time.monotonic() - getattr(self, "_db_failed_at", 0.0) >= DB_RETRY_SECONDS:
            self._db_ok = True
            self._db_warned = False
        return self._db_ok

    @property
    def db_enabled(self) -> bool:
        return self._db_available()

    async def connect_redis(self) -> None:
        try:
            import redis.asyncio as aioredis

            self._redis = aioredis.from_url(
                self.settings.redis_url, decode_responses=True
            )
            await self._redis.ping()
            logger.info("Connected to Redis at %s", self.settings.redis_url)
            self._redis_warned = False
        except Exception as exc:  # noqa: BLE001 - Redis is optional
            if not self._redis_warned:
                logger.warning("Redis unavailable (%s); continuing without cache", exc)
                self._redis_warned = True
            self._redis = None

    @property
    def ready(self) -> bool:
        """Database reachable, schema applied, saved cameras restored and no unsaved changes."""
        return self.db_enabled and self.schema_ready and self.cameras_restored and not self.pending

    def has_pending(self, camera_id: str) -> bool:
        return camera_id in self.pending

    def _load_pending(self) -> dict[str, dict | bool]:
        try:
            with open(self.settings.camera_intent_file, encoding="utf-8") as fh:
                saved = json.load(fh)
            return {k: v for k, v in saved.items() if v is False or isinstance(v, dict)}
        except FileNotFoundError:
            return {}
        except (OSError, ValueError) as exc:
            logger.error(
                "Could not read saved camera changes %s: %s", self.settings.camera_intent_file, exc
            )
            return {}

    def save_pending(self) -> bool:
        """Write unsaved camera changes to disk (temp file, fsync, rename). False if that failed."""
        path = self.settings.camera_intent_file
        tmp = f"{path}.tmp"
        try:
            os.makedirs(os.path.dirname(path), exist_ok=True)
            with open(tmp, "w", encoding="utf-8") as fh:
                json.dump(self.pending, fh)
                fh.flush()
                os.fsync(fh.fileno())
            os.replace(tmp, path)
            return True
        except OSError as exc:
            logger.error("Could not save camera changes to %s: %s", path, exc)
            return False

    def _set_pending(self, camera_id: str, value: dict | bool) -> bool:
        self.pending[camera_id] = value
        return self.save_pending()

    def _clear_pending(self, camera_id: str) -> None:
        if self.pending.pop(camera_id, None) is not None:
            self.save_pending()

    async def close(self) -> None:
        if self._redis is not None:
            await self._redis.close()

    # ------------------------------------------------------------------ #
    # Camera metadata
    # ------------------------------------------------------------------ #
    async def upsert_camera(self, data: dict) -> bool:
        """Save a camera's configuration. If the database is down it is kept and saved later."""
        self._set_pending(data["camera_id"], dict(data))
        if data.get("enabled", True):
            self.required.add(data["camera_id"])
        if not self._db_available():
            return False
        try:
            async with SessionLocal() as session:
                existing = await session.scalar(
                    select(models.Camera).where(
                        models.Camera.camera_id == data["camera_id"]
                    )
                )
                if existing:
                    for key, value in data.items():
                        setattr(existing, key, value)
                else:
                    session.add(models.Camera(**data))
                await session.commit()
            if self.pending.get(data["camera_id"]) == data:
                self._clear_pending(data["camera_id"])
            return True
        except Exception as exc:  # noqa: BLE001
            self._note_db_error(exc)
            return False

    async def set_camera_enabled(self, camera_id: str, enabled: bool) -> bool:
        """Retire or re-enable a camera without touching its analytics and alert history.

        A retirement the database could not record is kept and saved when it returns.
        """
        intent = self.pending.get(camera_id)
        if isinstance(intent, dict):
            self._set_pending(camera_id, {**intent, "enabled": enabled})
        elif not enabled:
            self._set_pending(camera_id, False)
        if not enabled:
            self.required.discard(camera_id)
            self.restore_errors.pop(camera_id, None)
        if not self._db_available():
            return False
        try:
            async with SessionLocal() as session:
                cam = await session.scalar(
                    select(models.Camera).where(models.Camera.camera_id == camera_id)
                )
                if cam is not None:
                    cam.enabled = enabled
                    await session.commit()
            if isinstance(self.pending.get(camera_id), dict):
                return await self.upsert_camera(self.pending[camera_id])
            self._clear_pending(camera_id)
            return cam is not None
        except Exception as exc:  # noqa: BLE001
            self._note_db_error(exc)
            return False

    async def delete_camera(self, camera_id: str) -> None:
        if not self._db_available():
            return
        try:
            async with SessionLocal() as session:
                cam = await session.scalar(
                    select(models.Camera).where(models.Camera.camera_id == camera_id)
                )
                if cam:
                    await session.delete(cam)
                    await session.commit()
        except Exception as exc:  # noqa: BLE001
            self._note_db_error(exc)

    async def list_cameras(self, strict: bool = False) -> list[models.Camera]:
        """Saved cameras. With strict, a database failure raises instead of looking like none."""
        if not self._db_available():
            if strict:
                raise StorageUnavailable("database unavailable")
            return []
        try:
            async with SessionLocal() as session:
                rows = await session.scalars(select(models.Camera))
                return list(rows)
        except Exception as exc:  # noqa: BLE001
            self._note_db_error(exc)
            if strict:
                raise StorageUnavailable(str(exc)) from exc
            return []

    # ------------------------------------------------------------------ #
    # Analytics
    # ------------------------------------------------------------------ #
    async def cache_latest(self, payload: dict) -> None:
        await self._cache_latest(payload)

    async def save_sample(self, payload: dict, transition: str | None = None) -> bool:
        """Store one sample and its alert change ("open" or "close") in one transaction.

        True only when both are written, so a failure retries the whole frame and the
        history never holds a sample without the alert change it caused.
        """
        await self._cache_latest(payload)
        if not self._db_available():
            return False
        cam = payload["camera_id"]
        key = payload.get("observation_key")
        try:
            async with SessionLocal() as session:
                # Already stored: an earlier commit landed but its answer was lost, or a restart
                # replayed the sample. That commit carried the alert change too, so this is done.
                if key and await session.scalar(
                    select(models.FrameAnalytics.id).where(
                        models.FrameAnalytics.observation_key == key
                    )
                ):
                    return True
                session.add(
                    models.FrameAnalytics(
                        camera_id=cam,
                        timestamp=datetime.fromtimestamp(payload["timestamp"], tz=UTC),
                        people_count=payload["people_count"],
                        density_score=payload["density_score"],
                        average_density=payload["average_density"],
                        max_density=payload["max_density"],
                        crowd_level=payload.get("crowd_level", "low"),
                        crowded_zones=payload.get("crowded_zones", []),
                        movement_index=payload.get("movement_index", 0.0),
                        fps=payload.get("fps", 0.0),
                        source_kind=payload.get("source_kind"),
                        observation_key=key,
                        generation=payload.get("generation"),
                    )
                )
                alert = self._alert_for(payload) if transition == "open" else None
                if alert is not None:
                    session.add(alert)
                elif transition == "close":
                    await session.execute(
                        update(models.Alert)
                        .where(models.Alert.camera_id == cam, models.Alert.cleared_at.is_(None))
                        .values(cleared_at=datetime.now(UTC), closed_observation=key)
                    )
                await session.commit()
            if alert is not None:
                logger.info("Alert (%s) on camera '%s': %s", alert.level, cam, alert.message)
            return True
        except Exception as exc:  # noqa: BLE001
            self.write_failures += 1
            self._note_db_error(exc)
            return False

    async def _cache_latest(self, payload: dict) -> None:
        if self._redis is None:
            return
        try:
            await self._redis.set(
                f"analytics:latest:{payload['camera_id']}",
                json.dumps(payload),
                ex=self.settings.redis_ttl_seconds,
            )
        except Exception:  # noqa: BLE001
            pass

    async def drop_cached_latest(self, camera_id: str) -> None:
        """Forget a removed camera's cached reading, so nothing reports it as current."""
        if self._redis is None:
            return
        try:
            await self._redis.delete(f"analytics:latest:{camera_id}")
        except Exception:  # noqa: BLE001
            pass

    async def get_cached_latest(self, camera_id: str) -> dict | None:
        if self._redis is None:
            return None
        try:
            raw = await self._redis.get(f"analytics:latest:{camera_id}")
            return json.loads(raw) if raw else None
        except Exception:  # noqa: BLE001
            return None

    async def analytics_history(
        self, camera_id: str, minutes: int = 60, limit: int = 500
    ) -> list[models.FrameAnalytics]:
        if not self._db_available():
            return []
        try:
            since = datetime.now(UTC) - timedelta(minutes=minutes)
            async with SessionLocal() as session:
                rows = await session.scalars(
                    select(models.FrameAnalytics)
                    .where(
                        models.FrameAnalytics.camera_id == camera_id,
                        models.FrameAnalytics.timestamp >= since,
                    )
                    .order_by(models.FrameAnalytics.timestamp.desc())
                    .limit(limit)
                )
                return list(rows)
        except Exception as exc:  # noqa: BLE001
            self._note_db_error(exc)
            raise StorageUnavailable(str(exc)) from exc

    async def purge_history(self, now: datetime | None = None) -> int | None:
        """Delete history older than the approved retention period; open episodes always stay.

        Returns rows deleted, or None when no period is set or the database is unavailable.
        """
        days = self.settings.analytics_retention_days
        if not days or not self._db_available():
            return None
        cutoff = (now or datetime.now(UTC)) - timedelta(days=days)
        try:
            async with SessionLocal() as session:
                deleted = 0
                for stmt in (
                    delete(models.FrameAnalytics).where(models.FrameAnalytics.timestamp < cutoff),
                    delete(models.HeatmapHistory).where(models.HeatmapHistory.timestamp < cutoff),
                    delete(models.Alert).where(
                        models.Alert.cleared_at.is_not(None), models.Alert.cleared_at < cutoff
                    ),
                ):
                    deleted += (await session.execute(stmt)).rowcount or 0
                await session.commit()
            return deleted
        except Exception as exc:  # noqa: BLE001
            self._note_db_error(exc)
            return None

    # ------------------------------------------------------------------ #
    # Alerts
    # ------------------------------------------------------------------ #
    # Alerts use the people count. max_density is normalised per frame for the
    # picture, so it says nothing absolute about how crowded the scene is.
    def exceeds_alert_threshold(self, payload: dict) -> bool:
        return payload.get("people_count", 0) >= self.settings.alert_people_threshold

    def below_rearm_threshold(self, payload: dict) -> bool:
        return payload.get("people_count", 0) < 0.8 * self.settings.alert_people_threshold

    async def open_alert_cameras(self) -> set[str] | None:
        """Cameras whose last alert episode has not cleared, or None if the database can't say.

        None is not the same as no open episodes: treating an outage as "none open" would
        alert again for an episode that is already recorded.
        """
        if not self._db_available():
            return None
        try:
            async with SessionLocal() as session:
                rows = await session.scalars(
                    select(models.Alert.camera_id).where(models.Alert.cleared_at.is_(None)).distinct()
                )
                return set(rows)
        except Exception as exc:  # noqa: BLE001
            self._note_db_error(exc)
            return None

    def _alert_for(self, payload: dict) -> models.Alert:
        people = payload.get("people_count", 0)
        threshold = self.settings.alert_people_threshold
        return models.Alert(
            camera_id=payload["camera_id"],
            level="critical" if people >= threshold * 1.5 else "warning",
            kind="crowd",
            message=f"Crowd threshold exceeded: {people} people (≥{threshold})",
            people_count=people,
            max_density=payload.get("max_density", 0.0),
            opened_observation=payload.get("observation_key"),
        )

    async def list_alerts(self, camera_id: str | None = None, limit: int = 100):
        if not self._db_available():
            return []
        try:
            async with SessionLocal() as session:
                stmt = (
                    select(models.Alert)
                    .order_by(models.Alert.timestamp.desc())
                    .limit(limit)
                )
                if camera_id:
                    stmt = stmt.where(models.Alert.camera_id == camera_id)
                rows = await session.scalars(stmt)
                return list(rows)
        except Exception as exc:  # noqa: BLE001
            self._note_db_error(exc)
            raise StorageUnavailable(str(exc)) from exc


# --------------------------------------------------------------------------- #
# Background persistence loop
# --------------------------------------------------------------------------- #
async def persistence_loop(
    manager: CameraManager, storage: StorageService, stop_event: asyncio.Event
) -> None:
    """Periodically persist the latest analytics from every active camera.

    Decouples the blocking pipeline threads from async DB writes: we sample the
    published latest analytics at a fixed cadence rather than writing on every
    frame. If the database is unavailable this loop still refreshes the Redis
    cache (if any) and otherwise idles cheaply.
    """
    settings = storage.settings
    period = max(0.5, settings.analytics_persist_interval / max(1, settings.target_fps))
    logger.info("Persistence loop started (every %.2fs)", period)
    last_saved: dict[str, str] = {}
    unsaved: dict[str, str] = {}  # newest sample per camera that is not stored yet
    # Open episodes come from the database, so a restart does not alert again for the same one.
    # Until the database answers, samples only refresh the cache and stay queued for saving.
    in_alert: set[str] | None = None

    def not_stored(stats: dict, cam: str, key: str) -> None:
        if unsaved.get(cam) not in (None, key):
            stats["lost"] += 1  # the previous unsaved sample was overwritten before it was stored
        unsaved[cam] = key

    while not stop_event.is_set():
        try:
            if in_alert is None:
                in_alert = await storage.open_alert_cameras()
            for pipeline in list(manager._pipelines.values()):  # noqa: SLF001
                payload = pipeline.latest_analytics()
                if not payload:
                    continue
                cam = payload["camera_id"]
                key = payload.get("observation_key") or f"{cam}:{payload.get('timestamp')}"
                # A frozen feed republishes the same sample; store each sample once.
                if last_saved.get(cam) == key:
                    continue
                stats = storage.observations.setdefault(cam, {"saved": 0, "lost": 0})
                stats.update(generation=payload.get("generation"), processed=payload.get("seq"))
                status = pipeline.snapshot_status()
                payload = {
                    **payload,
                    "fps": status.get("fps", 0.0),
                    "source_kind": status.get("source_kind"),
                }
                if in_alert is None:
                    await storage.cache_latest(payload)
                    not_stored(stats, cam, key)
                    continue
                # One alert per episode: open on entering, re-arm only once the scene drops
                # below 80% of the threshold (hysteresis). Recordings are history, never a live
                # episode.
                transition = None
                if payload.get("source_kind") == "file":
                    pass
                elif storage.exceeds_alert_threshold(payload) and cam not in in_alert:
                    transition = "open"
                elif cam in in_alert and storage.below_rearm_threshold(payload):
                    transition = "close"
                # The sample and its alert change commit together; a failure retries both.
                saved = await storage.save_sample(payload, transition)
                if manager._pipelines.get(cam) is not pipeline:  # noqa: SLF001
                    # Removed or replaced while this frame was in flight: its cache write must not
                    # bring a retired camera back. The sample itself is real history and is kept.
                    await storage.drop_cached_latest(cam)
                if not saved:
                    not_stored(stats, cam, key)
                    continue
                last_saved[cam] = key
                stats["saved"] += 1
                if unsaved.pop(cam, key) != key:
                    stats["lost"] += 1
                if transition == "open":
                    in_alert.add(cam)
                elif transition == "close":
                    in_alert.discard(cam)
        except Exception:  # noqa: BLE001
            logger.exception("Persistence loop iteration failed")

        try:
            await asyncio.wait_for(stop_event.wait(), timeout=period)
        except TimeoutError:
            pass

    logger.info("Persistence loop stopped")


async def reconcile(manager: CameraManager, storage: StorageService) -> bool:
    """Bring storage up and the running cameras in line with what was saved.

    Safe to call repeatedly: applies the schema, saves camera changes made while the database
    was down, and restores saved cameras once. Cameras an operator changed since this process
    started are left alone. True when there is nothing left to do.
    """
    from app.database.session import init_db
    from app.services.camera_service import validate_source

    if storage._redis is None:  # noqa: SLF001
        await storage.connect_redis()
    if not storage.schema_ready:
        try:
            await init_db()
        except Exception as exc:  # noqa: BLE001
            storage._note_db_error(exc)  # noqa: SLF001
            return False
        storage.schema_ready = True
        storage._db_ok = True  # noqa: SLF001
        logger.info("Database initialised")

    for cam_id in list(storage.pending):
        async with manager.lifecycle_lock(cam_id):
            intent = storage.pending.get(cam_id)
            if isinstance(intent, dict):
                await storage.upsert_camera(intent)
            elif intent is False:
                await storage.set_camera_enabled(cam_id, False)
    if storage.pending:
        return False

    # Every pass retries saved cameras that are enabled but not running (a source missing at boot
    # comes back when it returns). An operator's own change to a camera always wins over this.
    try:
        saved = await storage.list_cameras(strict=True)
    except StorageUnavailable:
        return False
    for cam in saved:
        if not cam.enabled:
            continue
        storage.required.add(cam.camera_id)
        async with manager.lifecycle_lock(cam.camera_id):
            if manager.touched(cam.camera_id) or manager.get_optional(cam.camera_id):
                storage.restore_errors.pop(cam.camera_id, None)
                continue
            try:
                manager.add(
                    cam.camera_id,
                    validate_source(cam.source, manager.settings),
                    crowd_thresholds=cam.crowd_thresholds,
                )
                storage.restore_errors.pop(cam.camera_id, None)
                logger.info("Restored camera '%s'", cam.camera_id)
            except Exception as exc:  # noqa: BLE001 - one bad camera must not block the rest
                if storage.restore_errors.get(cam.camera_id) != str(exc):
                    logger.warning(
                        "Could not restore camera '%s' (retrying): %s", cam.camera_id, exc
                    )
                storage.restore_errors[cam.camera_id] = str(exc)
    storage.cameras_restored = True
    return True


def camera_readiness(manager: CameraManager, storage: StorageService) -> dict[str, str]:
    """State of each required camera.

    Ready means "streaming": a fresh frame captured and processed.
    """
    states = {}
    for cam_id in sorted(storage.required):
        pipeline = manager.get_optional(cam_id)
        if pipeline is None:
            states[cam_id] = "not_started"
        else:
            states[cam_id] = pipeline.snapshot_status()["state"]
    return states


async def reconcile_loop(
    manager: CameraManager, storage: StorageService, stop_event: asyncio.Event, period: float = 10.0
) -> None:
    last_purge = 0.0
    while not stop_event.is_set():
        try:
            await reconcile(manager, storage)
            if time.monotonic() - last_purge >= 3600:
                deleted = await storage.purge_history()
                if deleted is not None:
                    last_purge = time.monotonic()
                    if deleted:
                        logger.info("Retention: deleted %d history rows", deleted)
        except Exception:  # noqa: BLE001
            logger.exception("Storage reconcile failed")
        try:
            await asyncio.wait_for(stop_event.wait(), timeout=period)
        except TimeoutError:
            pass


_storage: StorageService | None = None


def get_storage_service() -> StorageService:
    global _storage
    if _storage is None:
        _storage = StorageService()
    return _storage
