"""SQLAlchemy ORM models.

Only analytics and metadata are persisted. Raw CCTV frames are NEVER written
to the database (see ``Settings.store_raw_video``, disabled by default).
"""

from __future__ import annotations

from datetime import UTC, datetime

from sqlalchemy import (
    JSON,
    Boolean,
    DateTime,
    Float,
    ForeignKey,
    Integer,
    String,
    Text,
)
from sqlalchemy.orm import Mapped, mapped_column, relationship

from app.database.session import Base


def _utcnow() -> datetime:
    return datetime.now(UTC)


class Camera(Base):
    __tablename__ = "cameras"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    camera_id: Mapped[str] = mapped_column(String(64), unique=True, index=True)
    name: Mapped[str] = mapped_column(String(128))
    source: Mapped[str] = mapped_column(Text, doc="RTSP/HTTP URL, device index or file")
    location: Mapped[str | None] = mapped_column(String(256), nullable=True)
    latitude: Mapped[float | None] = mapped_column(Float, nullable=True)
    longitude: Mapped[float | None] = mapped_column(Float, nullable=True)
    enabled: Mapped[bool] = mapped_column(Boolean, default=True)
    # {"moderate": int|None, "crowded": int|None, "overcrowded": int|None}; None = server default.
    crowd_thresholds: Mapped[dict | None] = mapped_column(JSON, nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_utcnow)

    analytics: Mapped[list[FrameAnalytics]] = relationship(
        back_populates="camera", cascade="all, delete-orphan"
    )
    alerts: Mapped[list[Alert]] = relationship(
        back_populates="camera", cascade="all, delete-orphan"
    )


class FrameAnalytics(Base):
    __tablename__ = "frame_analytics"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    camera_id: Mapped[str] = mapped_column(
        String(64), ForeignKey("cameras.camera_id", ondelete="CASCADE"), index=True
    )
    timestamp: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), default=_utcnow, index=True
    )
    people_count: Mapped[int] = mapped_column(Integer, default=0)
    density_score: Mapped[float] = mapped_column(Float, default=0.0)
    average_density: Mapped[float] = mapped_column(Float, default=0.0)
    max_density: Mapped[float] = mapped_column(Float, default=0.0)
    crowd_level: Mapped[str] = mapped_column(String(16), default="low")
    crowded_zones: Mapped[dict] = mapped_column(JSON, default=list)
    movement_index: Mapped[float] = mapped_column(Float, default=0.0)
    fps: Mapped[float] = mapped_column(Float, default=0.0)
    # device, network or file, so history never mixes recordings with live coverage unmarked.
    source_kind: Mapped[str | None] = mapped_column(String(16), nullable=True)
    # camera:generation:seq of the processed frame. Unique (index made in migrations), so a retry
    # after a commit whose answer was lost, or a replay after restart, can not store it twice.
    observation_key: Mapped[str | None] = mapped_column(String(96), nullable=True)
    generation: Mapped[str | None] = mapped_column(String(32), nullable=True)

    camera: Mapped[Camera] = relationship(back_populates="analytics")


class HeatmapHistory(Base):
    __tablename__ = "heatmap_history"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    camera_id: Mapped[str] = mapped_column(
        String(64), ForeignKey("cameras.camera_id", ondelete="CASCADE"), index=True
    )
    timestamp: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), default=_utcnow, index=True
    )
    # A compact heatmap snapshot (downscaled JPEG, base64) — analytics artefact,
    # not raw video. Stored only when snapshotting is enabled.
    snapshot: Mapped[str | None] = mapped_column(Text, nullable=True)
    people_count: Mapped[int] = mapped_column(Integer, default=0)
    max_density: Mapped[float] = mapped_column(Float, default=0.0)


class Alert(Base):
    __tablename__ = "alerts"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    camera_id: Mapped[str] = mapped_column(
        String(64), ForeignKey("cameras.camera_id", ondelete="CASCADE"), index=True
    )
    timestamp: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), default=_utcnow, index=True
    )
    # Set when the scene drops back below the re-arm level. An alert without it is an open episode,
    # which survives a restart so the same episode is not alerted twice.
    cleared_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    level: Mapped[str] = mapped_column(String(16), default="warning")
    kind: Mapped[str] = mapped_column(String(32), default="crowd")
    message: Mapped[str] = mapped_column(Text)
    people_count: Mapped[int] = mapped_column(Integer, default=0)
    max_density: Mapped[float] = mapped_column(Float, default=0.0)
    acknowledged: Mapped[bool] = mapped_column(Boolean, default=False)
    # The samples that opened and closed this episode, written in the same transaction as them.
    opened_observation: Mapped[str | None] = mapped_column(String(96), nullable=True)
    closed_observation: Mapped[str | None] = mapped_column(String(96), nullable=True)

    camera: Mapped[Camera] = relationship(back_populates="alerts")
