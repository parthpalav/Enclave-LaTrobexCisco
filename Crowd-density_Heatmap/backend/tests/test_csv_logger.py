"""The IEEE CSV logger writes one encoding everywhere and never turns a missing count into 0."""

from __future__ import annotations

import csv
import sys
from pathlib import Path

import pytest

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
        1, None, "stale", "cam-1", "Gate, North", None, None, "none_unavailable", str(out), port
    )
    rows = list(csv.reader(out.open()))
    assert rows[0] == logger.CSV_HEADERS
    assert rows[1][4] == "" and rows[1][9] == "stale"
    assert rows[1][6] == "Gate, North" and rows[1][11] == ""
    assert port.data.decode().strip() == line


def test_an_older_file_gets_the_new_columns_without_shifting_rows(tmp_path):
    out = tmp_path / "old.csv"
    old_header = logger.CSV_HEADERS[:9]
    out.write_text(",".join(old_header) + "\n1,2026-01-01,10:00:00,2026-01-01 10:00:00,7,cam-1,Gate,1.0,2.0\n")
    logger.initialize_csv(str(out))
    logger.log_entry(2, 3, "ok", "cam-1", "", 1.0, 2.0, "surveyed", str(out), captured_at="2026-01-01T10:02:00")
    rows = list(csv.reader(out.open()))
    assert rows[0] == logger.CSV_HEADERS
    assert all(len(r) == len(logger.CSV_HEADERS) for r in rows)
    assert rows[1][:9] == ["1", "2026-01-01", "10:00:00", "2026-01-01 10:00:00", "7", "cam-1", "Gate", "1.0", "2.0"]
    assert rows[1][9:] == [""] * (len(logger.CSV_HEADERS) - 9)
    assert rows[2][11] == "2026-01-01T10:02:00"


def test_gps_never_falls_back_to_the_fixed_position(monkeypatch):
    fix = {}
    monkeypatch.setattr(logger, "fetch_camera_location", lambda api, cam: fix)
    where = lambda: logger.resolve_current_location("http://x", "cam-1", "gps", "Gate", 1.0, 2.0, 120, now=1000.0)  # noqa: E731
    assert (where()["latitude"], where()["source"]) == (None, "none_unavailable")
    fixed = logger.resolve_current_location("http://x", "cam-1", "fixed", "Gate", 1.0, 2.0)
    assert (fixed["latitude"], fixed["longitude"], fixed["source"], fixed["fix_at"]) == (1.0, 2.0, "surveyed", None)

    fix.update(camera_id="cam-1", location="", latitude=3.0, longitude=4.0, captured_at=950.0, accuracy_m=8.0)
    got = where()
    assert (got["latitude"], got["source"], got["accuracy_m"]) == (3.0, "browser_gps", 8.0)
    fix["captured_at"] = 800.0  # older than the allowed fix age: left empty, never used
    assert (where()["latitude"], where()["source"]) == (None, "none_stale")
    fix.update(captured_at=990.0, camera_id="cam-2")  # a fix for another camera
    assert (where()["latitude"], where()["source"]) == (None, "none_other_camera")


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
        assert logger.fetch_people_count("http://x", "cam-1") == (
            4, "ok", "2026-01-01T10:00:00.000+00:00", "2026-01-01T10:00:02.000+00:00"
        )
    finally:
        logger.set_auth(None)
    assert seen["auth"] == "Basic b3A6c2VjcmV0"


def test_capture_processing_export_and_fix_times_round_trip_unchanged(tmp_path, monkeypatch):
    out = tmp_path / "times.csv"
    logger.initialize_csv(str(out))
    assert oct(out.stat().st_mode & 0o777) == "0o600", "new files are owner-only"
    times = {
        "Captured_At": "2026-01-01T10:00:00.000+00:00",
        "Processed_At": "2026-01-01T10:00:02.500+00:00",
        "Location_Fix_At": "2026-01-01T09:59:30.000+00:00",
    }
    logger.log_entry(1, 0, "ok", "cam-1", "Gate", 1.5, 2.5, "browser_gps", str(out),
                     captured_at=times["Captured_At"], processed_at=times["Processed_At"],
                     location_fix_at=times["Location_Fix_At"], location_accuracy_m=8.0)
    row = next(csv.DictReader(out.open()))
    assert {k: row[k] for k in times} == times
    assert row["People_Count"] == "0" and row["Count_Status"] == "ok", "a real zero stays a zero"
    exported = logger.datetime.fromisoformat(row["Exported_At"])
    assert exported.utcoffset().total_seconds() == 0 and exported.isoformat() not in times.values()
    assert row["Location_Accuracy_M"] == "8.0"


def test_an_unknown_or_malformed_file_is_refused_and_left_as_it_was(tmp_path):
    other = tmp_path / "other.csv"
    other.write_text("Name,Email\nAda,ada@example.com\n")
    before = other.read_bytes()
    with pytest.raises(logger.CsvSchemaError, match="did not write"):
        logger.initialize_csv(str(other))
    assert other.read_bytes() == before

    # Rows longer than their header (an older build appended new-format rows under an old header).
    mixed = tmp_path / "mixed.csv"
    mixed.write_text(",".join(logger.CSV_HEADERS[:9]) + "\n" + ",".join(["1"] * 12) + "\n")
    before = mixed.read_bytes()
    with pytest.raises(logger.CsvSchemaError, match="line 2"):
        logger.initialize_csv(str(mixed))
    assert mixed.read_bytes() == before


def test_the_logger_exits_with_a_reason_instead_of_appending_to_a_foreign_file(tmp_path, monkeypatch):
    other = tmp_path / "other.csv"
    other.write_text("Name,Email\n")
    monkeypatch.setattr(sys, "argv", ["logger", "--run-once", "--output", str(other), "--lat", "1", "--lon", "2",
                                      "--camera-id", "cam-1"])
    with pytest.raises(SystemExit) as stop:
        logger.main()
    assert stop.value.code == 2 and other.read_text() == "Name,Email\n"


def test_retention_deletes_old_rows_and_keeps_undated_ones(tmp_path):
    out = tmp_path / "keep.csv"
    old_header = logger.CSV_HEADERS[:9]
    out.write_text(",".join(old_header) + "\n1,2025-01-01,10:00:00,2025-01-01 10:00:00,7,cam-1,Gate,1.0,2.0\n")
    logger.initialize_csv(str(out))
    logger.log_entry(2, 3, "ok", "cam-1", "", 1.0, 2.0, "surveyed", str(out))
    rows = list(csv.reader(out.open()))
    rows[2][logger.CSV_HEADERS.index("Exported_At")] = "2025-06-01T00:00:00.000+00:00"
    with out.open("w", newline="") as f:
        csv.writer(f).writerows(rows)
    logger.log_entry(3, 4, "ok", "cam-1", "", 1.0, 2.0, "surveyed", str(out))
    assert logger.prune_older_than(str(out), 30) == 1
    serials = [r[0] for r in csv.reader(out.open())][1:]
    assert serials == ["1", "3"], "the dated old row is gone, the undated legacy row is kept"
