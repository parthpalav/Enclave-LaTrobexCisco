"""Camera management endpoints."""

from __future__ import annotations

import asyncio

from fastapi import APIRouter, Depends, HTTPException, status
from pydantic import BaseModel

from app.core.logger import get_logger
from app.database.schemas import CameraCreate, CameraStatus
from app.services.camera_service import (
    CameraLimitReached,
    CameraManager,
    CameraNotFound,
    InvalidSource,
    Superseded,
    get_camera_manager,
    validate_source,
)
from app.services.storage_service import StorageService, get_storage_service
from app.services.stream_service import source_kind

logger = get_logger(__name__)
router = APIRouter(prefix="/camera", tags=["camera"])


class CameraRemove(BaseModel):
    camera_id: str


async def wait_until_streaming(pipeline, timeout: float, poll: float = 0.25) -> bool:
    """True once the pipeline has captured and processed a frame; False if it fails or times out."""
    loop = asyncio.get_running_loop()
    deadline = loop.time() + timeout
    while loop.time() < deadline:
        if pipeline.snapshot_status()["state"] == "streaming":
            return True
        if not pipeline.running:
            return False
        await asyncio.sleep(poll)
    return False


@router.post("/add", response_model=CameraStatus, status_code=status.HTTP_201_CREATED)
async def add_camera(
    payload: CameraCreate,
    manager: CameraManager = Depends(get_camera_manager),
    storage: StorageService = Depends(get_storage_service),
) -> CameraStatus:
    """Register a camera and start its real-time heatmap pipeline.

    - A disabled camera is saved but not started.
    - Same id and same source: thresholds change in place, the source is not reopened.
    - Same id, new source: the replacement must deliver a processed frame within
      ``replace_ready_seconds`` before it takes over; otherwise the current feed is kept.
    - A newer add, replace or remove for the same camera wins over this one if it arrives while
      this one waits; this request then gets 409 and changes nothing.
    - ``persisted`` says whether the configuration is saved. If not, it is saved once the
      database returns.
    """
    try:
        source = validate_source(payload.source, manager.settings)
    except InvalidSource as exc:
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_ENTITY, str(exc)) from exc

    crowd_thresholds = {
        "moderate": payload.crowd_moderate_threshold,
        "crowded": payload.crowd_crowded_threshold,
        "overcrowded": payload.crowd_overcrowded_threshold,
    }
    record = {
        "camera_id": payload.camera_id,
        "name": payload.name,
        "source": source,
        "location": payload.location,
        "latitude": payload.latitude,
        "longitude": payload.longitude,
        "enabled": payload.enabled,
        "crowd_thresholds": crowd_thresholds,
    }
    cam_id = payload.camera_id
    generation = manager.begin(cam_id)
    lock = manager.lifecycle_lock(cam_id)
    snapshot = None
    existing = manager.get_optional(cam_id)

    if payload.enabled and (existing is None or existing.source != source):
        try:
            pipeline = manager.stage(cam_id, source, crowd_thresholds)
        except CameraLimitReached as exc:
            raise HTTPException(status.HTTP_409_CONFLICT, str(exc)) from exc
        except Exception as exc:  # noqa: BLE001 - model or capture setup failure
            logger.exception("Could not start camera '%s'", cam_id)
            raise HTTPException(
                status.HTTP_503_SERVICE_UNAVAILABLE, f"Camera could not start: {exc}"
            ) from exc
        published = False
        try:  # the staged pipeline is discarded on every path that does not publish it
            if existing is not None:
                timeout = manager.settings.replace_ready_seconds
                if not await wait_until_streaming(pipeline, timeout):
                    state = pipeline.snapshot_status()["state"]
                    raise HTTPException(
                        status.HTTP_503_SERVICE_UNAVAILABLE,
                        f"The new source did not deliver a processed frame within {timeout:.0f}s "
                        f"({state}). The current feed was kept.",
                    )
            async with lock:
                try:
                    manager.commit(cam_id, pipeline, generation)
                except Superseded as exc:
                    raise HTTPException(
                        status.HTTP_409_CONFLICT,
                        "A newer change to this camera arrived first. Nothing was changed.",
                    ) from exc
                published = True
                persisted = await storage.upsert_camera(record)
        finally:
            if not published:
                manager.discard(pipeline)
        snapshot = pipeline.snapshot_status()
    else:
        async with lock:
            if manager.generation(cam_id) != generation:
                raise HTTPException(
                    status.HTTP_409_CONFLICT,
                    "A newer change to this camera arrived first. Nothing was changed.",
                )
            if payload.enabled:  # same source: thresholds change in place
                existing.set_thresholds(crowd_thresholds)
                snapshot = existing.snapshot_status()
            elif existing is not None:
                manager.remove(cam_id)
            persisted = await storage.upsert_camera(record)

    if not persisted:
        logger.warning("Camera '%s' changed now but its configuration is not saved yet", cam_id)
    if snapshot is None:
        snapshot = {
            "camera_id": payload.camera_id,
            "running": False,
            "connected": False,
            "fps": 0.0,
            "people_count": 0,
            "state": "disabled",
            "source_kind": source_kind(source),
        }
    return CameraStatus(**snapshot, persisted=persisted)


@router.post("/remove", status_code=status.HTTP_200_OK)
async def remove_camera(
    payload: CameraRemove,
    manager: CameraManager = Depends(get_camera_manager),
    storage: StorageService = Depends(get_storage_service),
) -> dict:
    """Mark a camera disabled, then stop it. Its analytics and alert history are kept.

    Removing takes a new generation at once, so a replacement still waiting to start can not
    bring the camera back. ``persisted: false`` means the database is down; the removal is kept
    in memory and saved when it returns.
    """
    cam_id = payload.camera_id
    manager.begin(cam_id)
    async with manager.lifecycle_lock(cam_id):
        # Stop processing first: a slow or down database must never keep a retired camera running.
        try:
            manager.remove(cam_id)
            running = True
        except CameraNotFound:
            running = False
        persisted = await storage.set_camera_enabled(cam_id, False)
        if not running and not persisted and not storage.has_pending(cam_id):
            raise HTTPException(status.HTTP_404_NOT_FOUND, "Camera not found")
    await storage.drop_cached_latest(cam_id)
    # Durable: in the database, or in the on-disk intent file that is replayed when the
    # database returns.
    durable = persisted or storage.pending.get(cam_id) is False or (
        isinstance(storage.pending.get(cam_id), dict)
        and storage.pending[cam_id].get("enabled") is False
    )
    if durable and not persisted:
        durable = storage.save_pending()
    if not durable:
        raise HTTPException(
            status.HTTP_503_SERVICE_UNAVAILABLE,
            "Camera stopped, but the removal could not be saved anywhere; "
            "a restart would bring it back. Retry.",
        )
    result = {"status": "removed", "camera_id": cam_id, "persisted": persisted, "durable": True}
    if not persisted:
        result["warning"] = (
            "Stopped now. The database is unavailable; the removal is saved on disk and written to "
            "the database when it returns, including across a restart."
        )
    return result


@router.get("/list", response_model=list[CameraStatus])
async def list_cameras(
    include_disabled: bool = False,
    manager: CameraManager = Depends(get_camera_manager),
    storage: StorageService = Depends(get_storage_service),
) -> list[CameraStatus]:
    """List running cameras, plus saved ones that are not running when include_disabled is set."""
    statuses = [CameraStatus(**s) for s in manager.statuses()]
    if include_disabled:
        running = {s.camera_id for s in statuses}
        for cam in await storage.list_cameras():
            if cam.camera_id not in running:
                statuses.append(
                    CameraStatus(
                        camera_id=cam.camera_id,
                        running=False,
                        connected=False,
                        fps=0.0,
                        people_count=0,
                        state="disabled" if not cam.enabled else "not_started",
                        source_kind=source_kind(cam.source),
                        persisted=True,
                    )
                )
    return statuses
