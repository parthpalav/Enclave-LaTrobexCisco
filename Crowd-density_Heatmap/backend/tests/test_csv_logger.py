"""The IEEE CSV logger writes one encoding everywhere and never turns a missing count into 0."""

from __future__ import annotations

import csv
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))

import ieee_csv_logger as logger  # noqa: E402


class FakeSerial:
    def __init__(self):
        self.data = b""

    def write(self, b):
        self.data += b

    def flush(self):
        pass


def test_missing_count_and_commas_are_encoded_the_same_everywhere(tmp_path):
    out = tmp_path / "log.csv"
    logger.initialize_csv(str(out))
    port = FakeSerial()
    _, line = logger.log_entry(
        1, None, "camera_not_streaming", "cam-1", "Gate, North", None, None, "unknown", str(out), port
    )
    rows = list(csv.reader(out.open()))
    assert rows[0] == logger.CSV_HEADERS
    assert rows[1][4] == "" and rows[1][9] == "camera_not_streaming"
    assert rows[1][6] == "Gate, North"
    assert port.data.decode().strip() == line


def test_location_is_left_empty_rather_than_guessed(monkeypatch):
    monkeypatch.setattr(logger, "fetch_camera_location", lambda api, cam: {})
    monkeypatch.delenv("GEO_LATITUDE", raising=False)
    monkeypatch.delenv("GEO_LONGITUDE", raising=False)
    assert logger.resolve_current_location("http://x", "cam-1", None, None, None, {}) == ("", None, None, "unknown")
