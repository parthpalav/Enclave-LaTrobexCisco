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
import time
from datetime import UTC, datetime, timedelta

from sqlalchemy import select, update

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

    # ------------------------------------------------------------------ #
    # Availability helpers
    # ------------------------------------------------------------------ #
    def _note_db_error(self, exc: Exception) -> None:
        self._db_ok = False
        self._db_failed_at = time.monotonic()
        if not self._db_warned:
            logger.warning(
                "Database unavailable (%s). Analytics persistence is DISABLED for "
                "this session; the live heatmap keeps working. Start PostgreSQL "
                "(or use the SQLite default) and restart to enable storage.",
                exc,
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
        except Exception as exc:  # noqa: BLE001 - Redis is optional
            logger.warning("Redis unavailable (%s); continuing without cache", exc)
            self._redis = None

    async def close(self) -> None:
        if self._redis is not None:
            await self._redis.close()

    # ------------------------------------------------------------------ #
    # Camera metadata
    # ------------------------------------------------------------------ #
    async def upsert_camera(self, data: dict) -> bool:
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
            return True
        except Exception as exc:  # noqa: BLE001
            self._note_db_error(exc)
            return False

    async def set_camera_enabled(self, camera_id: str, enabled: bool) -> bool:
        """Retire or re-enable a camera without touching its analytics and alert history."""
        if not self._db_available():
            return False
        try:
            async with SessionLocal() as session:
                cam = await session.scalar(
                    select(models.Camera).where(models.Camera.camera_id == camera_id)
                )
                if cam is None:
                    return False
                cam.enabled = enabled
                await session.commit()
            return True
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

    async def list_cameras(self) -> list[models.Camera]:
        if not self._db_available():
            return []
        try:
            async with SessionLocal() as session:
                rows = await session.scalars(select(models.Camera))
                return list(rows)
        except Exception as exc:  # noqa: BLE001
            self._note_db_error(exc)
            return []

    # ------------------------------------------------------------------ #
    # Analytics
    # ------------------------------------------------------------------ #
    async def save_analytics(self, payload: dict) -> bool:
        """Store one sample. True only when the database row was written."""
        # Always refresh the (optional) Redis cache, even without a database.
        await self._cache_latest(payload)

        if not self._db_available():
            return False
        try:
            record = models.FrameAnalytics(
                camera_id=payload["camera_id"],
                timestamp=datetime.fromtimestamp(payload["timestamp"], tz=UTC),
                people_count=payload["people_count"],
                density_score=payload["density_score"],
                average_density=payload["average_density"],
                max_density=payload["max_density"],
                crowd_level=payload.get("crowd_level", "low"),
                crowded_zones=payload.get("crowded_zones", []),
                movement_index=payload.get("movement_index", 0.0),
                fps=payload.get("fps", 0.0),
            )
            async with SessionLocal() as session:
                session.add(record)
                await session.commit()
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

    # ------------------------------------------------------------------ #
    # Alerts
    # ------------------------------------------------------------------ #
    # Alerts use the people count. max_density is normalised per frame for the
    # picture, so it says nothing absolute about how crowded the scene is.
    def exceeds_alert_threshold(self, payload: dict) -> bool:
        return payload.get("people_count", 0) >= self.settings.alert_people_threshold

    def below_rearm_threshold(self, payload: dict) -> bool:
        return payload.get("people_count", 0) < 0.8 * self.settings.alert_people_threshold

    async def open_alert_cameras(self) -> set[str]:
        """Cameras whose last alert episode has not cleared, so a restart does not alert again."""
        if not self._db_available():
            return set()
        try:
            async with SessionLocal() as session:
                rows = await session.scalars(
                    select(models.Alert.camera_id).where(models.Alert.cleared_at.is_(None)).distinct()
                )
                return set(rows)
        except Exception as exc:  # noqa: BLE001
            self._note_db_error(exc)
            return set()

    async def close_alert_episode(self, camera_id: str) -> bool:
        """Mark a camera's open alerts cleared. True when that is recorded."""
        if not self._db_available():
            return False
        try:
            async with SessionLocal() as session:
                await session.execute(
                    update(models.Alert)
                    .where(models.Alert.camera_id == camera_id, models.Alert.cleared_at.is_(None))
                    .values(cleared_at=datetime.now(UTC))
                )
                await session.commit()
            return True
        except Exception as exc:  # noqa: BLE001
            self._note_db_error(exc)
            return False

    async def maybe_raise_alert(self, payload: dict) -> models.Alert | None:
        if not self._db_available():
            return None
        people = payload.get("people_count", 0)
        max_density = payload.get("max_density", 0.0)
        if people < self.settings.alert_people_threshold:
            return None
        reasons = [f"{people} people (≥{self.settings.alert_people_threshold})"]
        level = "critical" if people >= self.settings.alert_people_threshold * 1.5 else "warning"

        try:
            alert = models.Alert(
                camera_id=payload["camera_id"],
                level=level,
                kind="crowd",
                message="Crowd threshold exceeded: " + "; ".join(reasons),
                people_count=people,
                max_density=max_density,
            )
            async with SessionLocal() as session:
                session.add(alert)
                await session.commit()
                await session.refresh(alert)
            logger.info(
                "Alert (%s) on camera '%s': %s", level, payload["camera_id"], alert.message
            )
            return alert
        except Exception as exc:  # noqa: BLE001
            self._note_db_error(exc)
            return None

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
    last_saved: dict[str, float] = {}
    # Open episodes come from the database, so a restart does not alert again for the same one.
    in_alert: dict[str, bool] = {cam: True for cam in await storage.open_alert_cameras()}

    while not stop_event.is_set():
        try:
            for pipeline in list(manager._pipelines.values()):  # noqa: SLF001
                payload = pipeline.latest_analytics()
                if not payload:
                    continue
                cam = payload["camera_id"]
                # A frozen feed republishes the same sample; store each sample once.
                if last_saved.get(cam) == payload.get("timestamp"):
                    continue
                status = pipeline.snapshot_status()
                payload = {**payload, "fps": status.get("fps", 0.0)}
                # Mark the sample done only once it is written, so a failed write is retried.
                if not await storage.save_analytics(payload):
                    continue
                last_saved[cam] = payload.get("timestamp")
                # One alert per episode: raise on entering, re-arm only once the
                # scene drops below 80% of the thresholds (hysteresis).
                over = storage.exceeds_alert_threshold(payload)
                if over and not in_alert.get(cam):
                    if await storage.maybe_raise_alert(payload) is not None:
                        in_alert[cam] = True
                elif in_alert.get(cam) and storage.below_rearm_threshold(payload):
                    if await storage.close_alert_episode(cam):
                        in_alert[cam] = False
        except Exception:  # noqa: BLE001
            logger.exception("Persistence loop iteration failed")

        try:
            await asyncio.wait_for(stop_event.wait(), timeout=period)
        except TimeoutError:
            pass

    logger.info("Persistence loop stopped")


_storage: StorageService | None = None


def get_storage_service() -> StorageService:
    global _storage
    if _storage is None:
        _storage = StorageService()
    return _storage
