"""Camera management endpoints."""

from __future__ import annotations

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


@router.post("/add", response_model=CameraStatus, status_code=status.HTTP_201_CREATED)
async def add_camera(
    payload: CameraCreate,
    manager: CameraManager = Depends(get_camera_manager),
    storage: StorageService = Depends(get_storage_service),
) -> CameraStatus:
    """Register a camera and start its real-time heatmap pipeline.

    A disabled camera is saved but not started. Re-adding an id replaces its
    pipeline only once the new one has started.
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
    if payload.enabled:
        try:
            pipeline = manager.add(payload.camera_id, source, crowd_thresholds)
        except CameraLimitReached as exc:
            raise HTTPException(status.HTTP_409_CONFLICT, str(exc)) from exc
        except Exception as exc:  # noqa: BLE001 - model or capture setup failure
            logger.exception("Could not start camera '%s'", payload.camera_id)
            raise HTTPException(
                status.HTTP_503_SERVICE_UNAVAILABLE, f"Camera could not start: {exc}"
            ) from exc
        snapshot = pipeline.snapshot_status()
    elif manager.get_optional(payload.camera_id) is not None:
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
        }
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
    """Stop a camera and mark it disabled. Its analytics and alert history are kept."""
    try:
        manager.remove(payload.camera_id)
    except CameraNotFound as exc:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Camera not found") from exc
    await storage.drop_cached_latest(payload.camera_id)
    persisted = await storage.set_camera_enabled(payload.camera_id, False)
    return {"status": "removed", "camera_id": payload.camera_id, "persisted": persisted}


@router.get("/list", response_model=list[CameraStatus])
async def list_cameras(
    manager: CameraManager = Depends(get_camera_manager),
) -> list[CameraStatus]:
    """List all active camera pipelines and their live status."""
    return [CameraStatus(**s) for s in manager.statuses()]
