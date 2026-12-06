"""YOLO person detector with integrated ByteTrack tracking.

Primary model is YOLOv11 with an automatic fallback to YOLOv8. Each detector
instance owns its own model so per-camera tracker state stays isolated when
several cameras run concurrently.
"""

from __future__ import annotations

from app.core.logger import get_logger
from app.models import Detection

logger = get_logger(__name__)


def resolve_device(preference: str) -> str:
    """Resolve the compute device, honouring an 'auto' preference."""
    if preference and preference != "auto":
        return preference
    try:
        import torch

        if torch.cuda.is_available():
            return "cuda:0"
        # Apple Silicon MPS is a nice-to-have for local dev.
        if getattr(torch.backends, "mps", None) and torch.backends.mps.is_available():
            return "mps"
    except Exception:  # pragma: no cover - torch may be absent in some envs
        pass
    return "cpu"


class YoloDetector:
    """Wraps an Ultralytics YOLO model for person detection + tracking."""

    def __init__(
        self,
        model_path: str,
        fallback_path: str,
        device: str = "auto",
        confidence: float = 0.30,
        iou: float = 0.45,
        imgsz: int = 640,
        person_class_id: int = 0,
        tracker_config: str = "bytetrack.yaml",
        half: bool = False,
        max_det: int = 300,
    ):
        self.device = resolve_device(device)
        self.confidence = confidence
        self.iou = iou
        self.imgsz = imgsz
        self.person_class_id = person_class_id
        self.tracker_config = tracker_config
        self.half = half and self.device.startswith("cuda")
        # Upper bound on detections per frame — raise for very dense crowds.
        self.max_det = max_det
        self.model_name = model_path
        self._model = self._load(model_path, fallback_path)

    def _load(self, model_path: str, fallback_path: str):
        from ultralytics import YOLO

        try:
            model = YOLO(model_path)
            self.model_name = model_path
            logger.info("Loaded YOLO model '%s' on %s", model_path, self.device)
        except Exception as exc:  # noqa: BLE001 - want a broad fallback
            logger.warning(
                "Failed to load primary model '%s' (%s); falling back to '%s'",
                model_path,
                exc,
                fallback_path,
            )
            model = YOLO(fallback_path)
            self.model_name = fallback_path
            logger.info("Loaded fallback YOLO model '%s'", fallback_path)
        model.to(self.device)
        return model

    def _to_detections(self, result) -> list[Detection]:
        detections: list[Detection] = []
        boxes = getattr(result, "boxes", None)
        if boxes is None or boxes.data is None or len(boxes) == 0:
            return detections

        xyxy = boxes.xyxy.cpu().numpy()
        confs = boxes.conf.cpu().numpy()
        classes = boxes.cls.cpu().numpy().astype(int)
        ids = (
            boxes.id.cpu().numpy().astype(int)
            if getattr(boxes, "id", None) is not None
            else [None] * len(xyxy)
        )

        for (x1, y1, x2, y2), conf, cls, tid in zip(xyxy, confs, classes, ids, strict=True):
            if cls != self.person_class_id:
                continue
            detections.append(
                Detection(
                    x1=float(x1),
                    y1=float(y1),
                    x2=float(x2),
                    y2=float(y2),
                    confidence=float(conf),
                    track_id=(int(tid) if tid is not None else None),
                )
            )
        return detections

    def detect(self, frame) -> list[Detection]:
        """Detection only — no tracking (used in tests and one-off inference)."""
        results = self._model.predict(
            frame,
            conf=self.confidence,
            iou=self.iou,
            imgsz=self.imgsz,
            classes=[self.person_class_id],
            device=self.device,
            half=self.half,
            max_det=self.max_det,
            verbose=False,
        )
        return self._to_detections(results[0])

    def track(self, frame) -> list[Detection]:
        """Detect + track people with maximum recall for dense crowds.

        Uses predict() for full detection recall (preserving all crowd members down to
        self.confidence) and matches ByteTrack track IDs where available.
        """
        # 1. Run prediction for complete recall (catches 40-65+ crowd members)
        results_pred = self._model.predict(
            frame,
            conf=self.confidence,
            iou=self.iou,
            imgsz=self.imgsz,
            classes=[self.person_class_id],
            device=self.device,
            half=self.half,
            max_det=self.max_det,
            verbose=False,
        )
        detections = self._to_detections(results_pred[0])

        # 2. Match ByteTrack IDs to detections where available
        try:
            results_track = self._model.track(
                frame,
                conf=self.confidence,
                iou=self.iou,
                imgsz=self.imgsz,
                classes=[self.person_class_id],
                device=self.device,
                half=self.half,
                max_det=self.max_det,
                persist=True,
                tracker=self.tracker_config,
                verbose=False,
            )
            tracked = self._to_detections(results_track[0])
            for d in detections:
                best_iou = 0.0
                best_tid = None
                for t in tracked:
                    if t.track_id is None:
                        continue
                    xi1 = max(d.x1, t.x1)
                    yi1 = max(d.y1, t.y1)
                    xi2 = min(d.x2, t.x2)
                    yi2 = min(d.y2, t.y2)
                    inter = max(0.0, xi2 - xi1) * max(0.0, yi2 - yi1)
                    area_d = (d.x2 - d.x1) * (d.y2 - d.y1)
                    area_t = (t.x2 - t.x1) * (t.y2 - t.y1)
                    union = area_d + area_t - inter
                    iou = inter / max(1e-6, union)
                    if iou > best_iou and iou > 0.3:
                        best_iou = iou
                        best_tid = t.track_id
                if best_tid is not None:
                    d.track_id = best_tid
        except Exception as exc:  # noqa: BLE001
            logger.warning("Tracking refinement skipped: %s", exc)

        return detections
