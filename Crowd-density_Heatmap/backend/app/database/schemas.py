"""Pydantic request/response schemas (API contract)."""

from __future__ import annotations

from datetime import datetime

from pydantic import BaseModel, ConfigDict, Field


# --------------------------------------------------------------------------- #
# Camera
# --------------------------------------------------------------------------- #
class CameraCreate(BaseModel):
    camera_id: str = Field(..., examples=["cam-01"], max_length=64)
    name: str = Field(..., examples=["Main Gate"])
    source: str = Field(
        ...,
        description="RTSP/HTTP stream URL, local file path, or webcam index (e.g. '0').",
        examples=["rtsp://user:pass@192.168.1.10:554/stream1"],
    )
    location: str | None = Field(default=None, examples=["North Entrance"])
    latitude: float | None = None
    longitude: float | None = None
    enabled: bool = True

    # Optional per-camera crowd thresholds (people count). None → use server
    # defaults from configuration.
    crowd_moderate_threshold: int | None = Field(default=None, ge=1)
    crowd_crowded_threshold: int | None = Field(default=None, ge=1)
    crowd_overcrowded_threshold: int | None = Field(default=None, ge=1)


class CameraOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    camera_id: str
    name: str
    source: str
    location: str | None
    latitude: float | None
    longitude: float | None
    enabled: bool
    created_at: datetime


class CameraStatus(BaseModel):
    camera_id: str
    running: bool
    connected: bool
    fps: float
    people_count: int
    last_frame_at: float | None = None
    state: str = "starting"
    source_kind: str = "device"
    source_fingerprint: str | None = None
    model: str | None = None
    last_capture_at: float | None = None
    last_processed_at: float | None = None
    last_error: str | None = None
    persisted: bool | None = None


# --------------------------------------------------------------------------- #
# Analytics
# --------------------------------------------------------------------------- #
class CrowdedZone(BaseModel):
    x: float
    y: float
    radius: float
    intensity: float


class AnalyticsOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    camera_id: str
    timestamp: datetime
    people_count: int
    density_score: float
    average_density: float
    max_density: float
    crowd_level: str = "low"
    crowded_zones: list[dict] = []
    movement_index: float = 0.0
    fps: float = 0.0
    source_kind: str | None = None


class AlertOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: int
    camera_id: str
    timestamp: datetime
    level: str
    kind: str
    message: str
    people_count: int
    max_density: float
    acknowledged: bool


# --------------------------------------------------------------------------- #
# Heatmap
# --------------------------------------------------------------------------- #
class HeatmapOut(BaseModel):
    camera_id: str
    timestamp: float
    image: str = Field(..., description="Base64 JPEG data-URI of the heatmap overlay.")
    people_count: int
    max_density: float
    # camera:generation:seq of the frame the image and the numbers both come from.
    observation_key: str | None = None


class HealthOut(BaseModel):
    status: str
    version: str
    environment: str
    device: str
    cameras_active: int
    uptime_seconds: float
    storage_ok: bool = True
    storage_write_failures: int = 0
    cameras_restored: bool = True
    pending_camera_changes: int = 0
    # Each required (enabled, saved) camera: "streaming" once a fresh frame was captured and
    # processed.
    cameras: dict[str, str] = {}
    camera_errors: dict[str, str] = {}
    # Per camera: generation, processed (frames in this generation), saved, lost. The loop
    # stores one sample per period on purpose; "lost" are samples it tried to store that a
    # newer frame overwrote.
    observations: dict[str, dict] = {}
