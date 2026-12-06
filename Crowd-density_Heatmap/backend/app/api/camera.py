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
    - ``persisted`` says whether the configuration will survive a restart.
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
    snapshot = None
    existing = manager.get_optional(payload.camera_id)
    if payload.enabled and existing is not None and existing.source == source:
        existing.set_thresholds(crowd_thresholds)
        snapshot = existing.snapshot_status()
    elif payload.enabled:
        try:
            pipeline = manager.stage(payload.camera_id, source, crowd_thresholds)
        except CameraLimitReached as exc:
            raise HTTPException(status.HTTP_409_CONFLICT, str(exc)) from exc
        except Exception as exc:  # noqa: BLE001 - model or capture setup failure
            logger.exception("Could not start camera '%s'", payload.camera_id)
            raise HTTPException(
                status.HTTP_503_SERVICE_UNAVAILABLE, f"Camera could not start: {exc}"
            ) from exc
        if existing is not None:
            timeout = manager.settings.replace_ready_seconds
            if not await wait_until_streaming(pipeline, timeout):
                state = pipeline.snapshot_status()["state"]
                manager.discard(pipeline)
                raise HTTPException(
                    status.HTTP_503_SERVICE_UNAVAILABLE,
                    f"The new source did not deliver a processed frame within {timeout:.0f}s "
                    f"({state}). "
                    "The current feed was kept.",
                )
        manager.commit(payload.camera_id, pipeline)
        snapshot = pipeline.snapshot_status()
    elif existing is not None:
        manager.remove(payload.camera_id)

    persisted = await storage.upsert_camera(
        {
            "camera_id": payload.camera_id,
            "name": payload.name,
            "source": source,
            "location": payload.location,
            "latitude": payload.latitude,
            "longitude": payload.longitude,
            "enabled": payload.enabled,
            "crowd_thresholds": crowd_thresholds,
        }
    )
    if not persisted:
        logger.warning(
            "Camera '%s' runs now but its configuration was not saved", payload.camera_id
        )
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

    The durable change goes first, so a camera is never stopped now only to come back after a
    restart without anyone being told: ``persisted: false`` says it will.
    """
    persisted = await storage.set_camera_enabled(payload.camera_id, False)
    try:
        manager.remove(payload.camera_id)
    except CameraNotFound as exc:
        if not persisted:
            raise HTTPException(status.HTTP_404_NOT_FOUND, "Camera not found") from exc
    await storage.drop_cached_latest(payload.camera_id)
    result = {"status": "removed", "camera_id": payload.camera_id, "persisted": persisted}
    if not persisted:
        result["warning"] = (
            "Stopped now, but the database did not record it; the camera returns after a restart."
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
