"""Health/readiness endpoint."""

from __future__ import annotations

import time

from fastapi import APIRouter, Depends, Response

from app import __version__
from app.core.config import Settings, get_settings
from app.database.schemas import HealthOut
from app.models.yolo_detector import resolve_device
from app.services.camera_service import CameraManager, get_camera_manager
from app.services.storage_service import StorageService, camera_readiness, get_storage_service

router = APIRouter(tags=["health"])
_START_TIME = time.time()


@router.get("/health", response_model=HealthOut)
async def health(
    response: Response,
    settings: Settings = Depends(get_settings),
    manager: CameraManager = Depends(get_camera_manager),
    storage: StorageService = Depends(get_storage_service),
) -> HealthOut:
    """Readiness probe. "degraded" while the database, schema or camera restore is not done,
    or while any required camera is not streaming fresh frames.

    With REQUIRE_DATABASE=true a degraded engine answers 503, so a deployment can wait on it.
    """
    cameras = camera_readiness(manager, storage)
    # Ready only when every required camera is streaming; a missing or stalled source keeps it
    # degraded.
    ready = storage.ready and all(state == "streaming" for state in cameras.values())
    if not ready and settings.require_database:
        response.status_code = 503
    return HealthOut(
        status="ok" if ready else "degraded",
        version=__version__,
        environment=settings.environment,
        device=resolve_device(settings.yolo_device),
        cameras_active=manager.active_count,
        storage_ok=storage.db_enabled,
        storage_write_failures=storage.write_failures,
        cameras_restored=storage.cameras_restored,
        pending_camera_changes=len(storage.pending),
        cameras=cameras,
        camera_errors=dict(storage.restore_errors),
        observations={cam: dict(stats) for cam, stats in storage.observations.items()},
        uptime_seconds=round(time.time() - _START_TIME, 1),
    )
