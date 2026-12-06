"""Camera location reported by an operator's browser.

Each reading is scoped to one camera, carries when it was captured and how
accurate it was, and expires. Nothing here is a venue-wide "current location":
a reading only says where one camera's operator device was, and when.
"""

from __future__ import annotations

import logging
import threading
import time

from fastapi import APIRouter, Depends, HTTPException, Query, status
from pydantic import BaseModel, Field

from app.services.camera_service import CameraManager, get_camera_manager

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/location", tags=["location"])

# shortcut: kept in memory for RETENTION_SECONDS and lost on restart;
# store it in the database if location history is ever needed.
RETENTION_SECONDS = 3600
MAX_CLOCK_SKEW_SECONDS = 60
CAMERA_ID_PATTERN = r"^[A-Za-z0-9_-]{1,64}$"


class LocationUpdate(BaseModel):
    camera_id: str = Field(..., pattern=CAMERA_ID_PATTERN)
    latitude: float = Field(..., ge=-90, le=90)
    longitude: float = Field(..., ge=-180, le=180)
    accuracy_m: float | None = Field(default=None, ge=0, description="GPS accuracy in metres")
    captured_at: float | None = Field(default=None, description="Epoch seconds of the fix")
    location: str | None = Field(default=None, max_length=120, description="Optional place name")


_readings: dict[str, dict] = {}
_lock = threading.Lock()


def _prune(now: float) -> None:
    for cam_id in [c for c, r in _readings.items() if now - r["captured_at"] > RETENTION_SECONDS]:
        del _readings[cam_id]


@router.post("/update", status_code=status.HTTP_200_OK)
async def update_location(
    payload: LocationUpdate, manager: CameraManager = Depends(get_camera_manager)
) -> dict:
    """Store the latest fix for a running camera. Older or future-dated fixes are refused."""
    if manager.get_optional(payload.camera_id) is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "No running camera with this id")
    now = time.time()
    captured_at = payload.captured_at if payload.captured_at is not None else now
    if captured_at > now + MAX_CLOCK_SKEW_SECONDS or now - captured_at > RETENTION_SECONDS:
        raise HTTPException(
            status.HTTP_422_UNPROCESSABLE_ENTITY, "captured_at is outside the accepted window"
        )
    reading = {
        "camera_id": payload.camera_id,
        "latitude": round(payload.latitude, 6),
        "longitude": round(payload.longitude, 6),
        "accuracy_m": payload.accuracy_m,
        "captured_at": captured_at,
        "location": payload.location or f"GPS ({payload.latitude:.4f}, {payload.longitude:.4f})",
        "source": "browser_gps",
    }
    with _lock:
        _prune(now)
        held = _readings.get(payload.camera_id)
        if held and held["captured_at"] >= captured_at:
            return {"status": "ignored_older", "current": held}
        _readings[payload.camera_id] = reading
    logger.info("Location for camera '%s' updated (±%s m)", payload.camera_id, payload.accuracy_m)
    return {"status": "ok", "current": reading}


@router.get("/current")
async def get_current_location(camera_id: str = Query(..., pattern=CAMERA_ID_PATTERN)) -> dict:
    """Latest unexpired fix for one camera, with its age. 404 when there is none."""
    now = time.time()
    with _lock:
        _prune(now)
        reading = _readings.get(camera_id)
    if reading is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "No recent location for this camera")
    return {**reading, "age_seconds": round(now - reading["captured_at"], 1)}
