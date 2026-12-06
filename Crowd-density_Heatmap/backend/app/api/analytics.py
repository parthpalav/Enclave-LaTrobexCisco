"""Crowd analytics endpoints."""

from __future__ import annotations

from fastapi import APIRouter, Depends, HTTPException, Query, status

from app.database.schemas import AlertOut, AnalyticsOut
from app.services.camera_service import CameraManager, get_camera_manager
from app.services.storage_service import StorageService, StorageUnavailable, get_storage_service

router = APIRouter(prefix="/analytics", tags=["analytics"])


@router.get("/current")
async def current_analytics(
    camera_id: str = Query(..., description="Camera identifier"),
    fresh: bool = Query(
        False, description="Only answer with data from a camera that is streaming now"
    ),
    manager: CameraManager = Depends(get_camera_manager),
    storage: StorageService = Depends(get_storage_service),
) -> dict:
    """Return the most recent analytics for a camera, labelled with its state.

    Every answer says whether it is current (``stale``). With ``fresh=true`` an
    answer that is not current is refused instead of returned.
    """
    pipeline = manager.get_optional(camera_id)
    if pipeline is not None:
        latest = pipeline.current_analytics()
        if latest:
            if fresh and latest["stale"]:
                raise HTTPException(status.HTTP_409_CONFLICT, f"Camera is {latest['state']}")
            return latest
    elif fresh:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Camera is not running")

    cached = await storage.get_cached_latest(camera_id)
    if cached and pipeline is None:
        # Kept by Redis from an earlier run: useful history, never current.
        return {**cached, "state": "not_running", "stale": True}
    raise HTTPException(status.HTTP_404_NOT_FOUND, "No analytics available yet")


@router.get("/history", response_model=list[AnalyticsOut])
async def analytics_history(
    camera_id: str = Query(...),
    minutes: int = Query(60, ge=1, le=1440),
    limit: int = Query(500, ge=1, le=5000),
    storage: StorageService = Depends(get_storage_service),
) -> list[AnalyticsOut]:
    """Return historical analytics for a camera over the last N minutes."""
    if not storage.db_enabled:
        raise HTTPException(status.HTTP_503_SERVICE_UNAVAILABLE, "Analytics storage is unavailable")
    try:
        rows = await storage.analytics_history(camera_id, minutes=minutes, limit=limit)
    except StorageUnavailable as exc:
        raise HTTPException(
            status.HTTP_503_SERVICE_UNAVAILABLE, "Analytics storage is unavailable"
        ) from exc
    return [AnalyticsOut.model_validate(r) for r in rows]


@router.get("/alerts", response_model=list[AlertOut])
async def list_alerts(
    camera_id: str | None = Query(None),
    limit: int = Query(100, ge=1, le=1000),
    storage: StorageService = Depends(get_storage_service),
) -> list[AlertOut]:
    """Return recent crowd alerts, optionally filtered by camera."""
    if not storage.db_enabled:
        raise HTTPException(status.HTTP_503_SERVICE_UNAVAILABLE, "Analytics storage is unavailable")
    try:
        rows = await storage.list_alerts(camera_id=camera_id, limit=limit)
    except StorageUnavailable as exc:
        raise HTTPException(
            status.HTTP_503_SERVICE_UNAVAILABLE, "Analytics storage is unavailable"
        ) from exc
    return [AlertOut.model_validate(r) for r in rows]
