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
        1, None, "camera_not_streaming", "cam-1", "Gate, North", None, None, "gps_unavailable", str(out), port
    )
    rows = list(csv.reader(out.open()))
    assert rows[0] == logger.CSV_HEADERS
    assert rows[1][4] == "" and rows[1][9] == "camera_not_streaming"
    assert rows[1][6] == "Gate, North" and rows[1][11] == ""
    assert port.data.decode().strip() == line


def test_an_older_file_gets_the_new_columns_without_shifting_rows(tmp_path):
    out = tmp_path / "old.csv"
    old_header = logger.CSV_HEADERS[:9]
    out.write_text(",".join(old_header) + "\n1,2026-01-01,10:00:00,2026-01-01 10:00:00,7,cam-1,Gate,1.0,2.0\n")
    logger.initialize_csv(str(out))
    logger.log_entry(2, 3, "ok", "cam-1", "", 1.0, 2.0, "fixed", str(out), captured_at="2026-01-01T10:02:00")
    rows = list(csv.reader(out.open()))
    assert rows[0] == logger.CSV_HEADERS
    assert all(len(r) == len(logger.CSV_HEADERS) for r in rows)
    assert rows[1][4] == "7" and rows[1][11] == ""
    assert rows[2][11] == "2026-01-01T10:02:00"


def test_gps_never_falls_back_to_the_fixed_position(monkeypatch):
    monkeypatch.setattr(logger, "fetch_camera_location", lambda api, cam: {})
    got = logger.resolve_current_location("http://x", "cam-1", "gps", "Gate", 1.0, 2.0)
    assert got == ("Gate", None, None, "gps_unavailable")
    fixed = logger.resolve_current_location("http://x", "cam-1", "fixed", "Gate", 1.0, 2.0)
    assert fixed == ("Gate", 1.0, 2.0, "fixed")


def test_basic_auth_is_sent_with_requests(monkeypatch):
    seen = {}

    class Resp:
        def __enter__(self):
            return self

        def __exit__(self, *a):
            return False

        def read(self):
            # Processed 2 s after capture: the CSV must carry the capture time.
            return b'{"people_count": 4, "source_kind": "device", "timestamp": 1767261602.0, "captured_at": 1767261600.0}'

    def fake_urlopen(req, timeout):
        seen["auth"] = req.get_header("Authorization")
        return Resp()

    monkeypatch.setattr(logger.urllib.request, "urlopen", fake_urlopen)
    logger.set_auth("op:secret")
    try:
        assert logger.fetch_people_count("http://x", "cam-1") == (4, "ok", "2026-01-01T10:00:00.000+00:00")
    finally:
        logger.set_auth(None)
    assert seen["auth"] == "Basic b3A6c2VjcmV0"
