"""Camera lifecycle manager.

A process-wide singleton that owns the running :class:`CameraPipeline`
instances and enforces the configured camera limit. The API layer talks to
this manager; it never touches pipelines directly.
"""

from __future__ import annotations

import asyncio
import threading
from collections import defaultdict
from pathlib import Path
from urllib.parse import urlsplit

from app.core.config import Settings, get_settings
from app.core.logger import get_logger
from app.services.stream_service import NETWORK_SCHEMES, CameraPipeline

logger = get_logger(__name__)


class CameraNotFound(Exception):
    pass


class CameraLimitReached(Exception):
    pass


class InvalidSource(Exception):
    pass


class Superseded(Exception):
    """A newer add, replace or remove for the same camera arrived while this one was waiting."""


def redact_source(source: str) -> str:
    """A source safe to log or show: any user:password in a stream URL is removed."""
    parts = urlsplit(source)
    if not parts.netloc or "@" not in parts.netloc:
        return source
    return parts._replace(netloc="***@" + parts.netloc.rsplit("@", 1)[1]).geturl()


def validate_source(source: str, settings: Settings) -> str:
    """Accept a device index, a network stream URL, or a file inside an approved media root."""
    s = source.strip()
    if not s:
        raise InvalidSource("Source is empty")
    if s.isdigit():
        return s
    if s.lower().startswith(NETWORK_SCHEMES):
        allowed = {h.lower() for h in settings.allowed_stream_hosts}
        host = (urlsplit(s).hostname or "").lower()
        if allowed and host not in allowed:
            raise InvalidSource(f"Stream host '{host}' is not in ALLOWED_STREAM_HOSTS")
        return s
    if "://" in s:
        raise InvalidSource("Only rtsp, rtsps, http, https and rtmp streams are supported")
    roots = [Path(r).resolve() for r in settings.media_roots]
    candidate = Path(s)
    candidates = [candidate] if candidate.is_absolute() else [r / candidate for r in roots]
    for path in candidates:
        resolved = path.resolve()
        if any(resolved.is_relative_to(root) for root in roots) and resolved.is_file():
            return str(resolved)
    raise InvalidSource(
        "File sources must exist inside an approved media folder: " + ", ".join(map(str, roots))
    )


class CameraManager:
    """Manages the set of active camera pipelines."""

    def __init__(self, settings: Settings | None = None):
        self.settings = settings or get_settings()
        self._pipelines: dict[str, CameraPipeline] = {}
        self._staged: dict[int, str] = {}  # id(pipeline) -> camera id, reserved against the limit
        self._generation: dict[str, int] = defaultdict(int)
        self._locks: dict[str, asyncio.Lock] = defaultdict(asyncio.Lock)
        self._lock = threading.Lock()

    # Every add, replace or remove takes a new generation at once. A staged pipeline may only be
    # published if no newer request has started since, so the latest request always wins.
    def begin(self, camera_id: str) -> int:
        with self._lock:
            self._generation[camera_id] += 1
            return self._generation[camera_id]

    def generation(self, camera_id: str) -> int:
        return self._generation[camera_id]

    def touched(self, camera_id: str) -> bool:
        """True once an operator request has acted on this camera in this process."""
        return self._generation[camera_id] > 0

    def lifecycle_lock(self, camera_id: str) -> asyncio.Lock:
        """Held while a request publishes and saves its outcome, so runtime and database agree."""
        return self._locks[camera_id]

    def stage(
        self, camera_id: str, source: str, crowd_thresholds: dict | None = None
    ) -> CameraPipeline:
        """Build and start a pipeline without publishing it. The current feed keeps running."""
        with self._lock:
            ids = set(self._pipelines) | set(self._staged.values())
            if camera_id not in ids and len(ids) >= self.settings.max_cameras:
                raise CameraLimitReached(f"Maximum of {self.settings.max_cameras} cameras reached")
            pipeline = CameraPipeline(
                camera_id, source, self.settings, crowd_thresholds=crowd_thresholds
            )
            self._staged[id(pipeline)] = camera_id
        try:
            pipeline.start()
        except Exception:
            self.discard(pipeline)
            raise
        return pipeline

    def commit(
        self, camera_id: str, pipeline: CameraPipeline, generation: int | None = None
    ) -> None:
        """Publish a staged pipeline and stop the one it replaces, unless a newer request won."""
        with self._lock:
            if generation is not None and generation != self._generation[camera_id]:
                superseded = True
            else:
                superseded = False
                self._staged.pop(id(pipeline), None)
                replacing = self._pipelines.get(camera_id)
                self._pipelines[camera_id] = pipeline
        if superseded:
            self.discard(pipeline)
            raise Superseded(camera_id)
        if replacing is not None and replacing is not pipeline:
            replacing.stop()

    def discard(self, pipeline: CameraPipeline) -> None:
        """Stop a staged pipeline that will not be published and free its reserved slot."""
        with self._lock:
            self._staged.pop(id(pipeline), None)
        pipeline.stop()

    def add(
        self, camera_id: str, source: str, crowd_thresholds: dict | None = None
    ) -> CameraPipeline:
        """Stage and publish at once. Used at startup, where there is no feed to protect."""
        pipeline = self.stage(camera_id, source, crowd_thresholds)
        self.commit(camera_id, pipeline)
        return pipeline

    def remove(self, camera_id: str) -> None:
        with self._lock:
            pipeline = self._pipelines.pop(camera_id, None)
        if pipeline is None:
            raise CameraNotFound(camera_id)
        pipeline.stop()

    def get(self, camera_id: str) -> CameraPipeline:
        pipeline = self._pipelines.get(camera_id)
        if pipeline is None:
            raise CameraNotFound(camera_id)
        return pipeline

    def get_optional(self, camera_id: str) -> CameraPipeline | None:
        return self._pipelines.get(camera_id)

    def list_ids(self) -> list[str]:
        return list(self._pipelines.keys())

    def statuses(self) -> list[dict]:
        return [p.snapshot_status() for p in self._pipelines.values()]

    @property
    def active_count(self) -> int:
        return len(self._pipelines)

    def shutdown(self) -> None:
        with self._lock:
            for pipeline in self._pipelines.values():
                pipeline.stop()
            self._pipelines.clear()
            self._staged.clear()


# Process-wide singleton (simple DI seam — overridable in tests).
_manager: CameraManager | None = None


def get_camera_manager() -> CameraManager:
    global _manager
    if _manager is None:
        _manager = CameraManager()
    return _manager
