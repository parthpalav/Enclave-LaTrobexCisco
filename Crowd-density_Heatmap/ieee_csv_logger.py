#!/usr/bin/env python3
"""IEEE CSV Data Logger for Crowd Density & People Detection.

This script logs people detection analytics from the CrowdVision engine at regular
intervals (default: every 2 minutes / 120 seconds) along with dynamic geographical location data.

CSV Format:
    Serial Number, Date, Time, Timestamp, People Count, Camera ID, Location, Latitude, Longitude,
    Count Status, Location Source, Captured At, Processed At, Exported At, Location Fix At,
    Location Accuracy M

    People Count is empty when no current reading was available; it is never written as 0.
    Count Status tells them apart: ok (a real count, 0 included), recording (from a file, not
    live), stale (the camera is not streaming now), or why it is unavailable.
    Four times are kept apart, all ISO 8601 UTC: Captured At (the camera took the frame),
    Processed At (detection finished), Exported At (this row was written; Date, Time and
    Timestamp are the same instant in local time) and Location Fix At (the GPS fix was taken).
    The location comes from exactly one source you choose (--location-source). Location Source
    says which: "surveyed" (--lat/--lon or GEO_LATITUDE/GEO_LONGITUDE), "browser_gps" (the
    camera's own fix, no older than --max-fix-age), or "none_unavailable", "none_stale" or
    "none_other_camera" with the coordinates left empty. One never stands in for the other.
    The same CSV encoding is used for the file, stdout and the serial port.

    An existing file must have this header or an older version of it (a prefix): older files
    get the new columns added, values unmoved. Any other header, or a row that does not fit its
    header, stops the logger before it writes anything, and the file is left as it was.
    New files are created readable by their owner only. --retain-days deletes rows exported
    longer ago than that.

Features:
    - Auto-increments serial numbers.
    - Generates date (YYYY-MM-DD) and time (HH:MM:SS).
    - Logs people count fetched from live CrowdVision backend API.
    - Uses either a fixed surveyed location or the camera's own recent GPS fix, never a mix.
    - Sends HTTP basic credentials (--auth or CROWDVISION_AUTH) when the API sits behind a login.
    - Appends data to a CSV file every 2 minutes.
    - Prints CSV data to stdout for piping to serial ports or external IEEE interfaces.
    - Optional direct Serial Port support (via pySerial) to transmit data to IEEE hardware ports.

Usage:
    # Run continuous logger with dynamic location detection (every 2 minutes)
    python3 ieee_csv_logger.py

    # A camera at a surveyed, fixed position
    python3 ieee_csv_logger.py --location "Main Gate Campus" --lat 18.5204 --lon 73.8567

    # A phone camera that reports its own GPS fix
    python3 ieee_csv_logger.py --location-source gps --camera-id phone_1

    # Specify custom interval (120 seconds) and custom output file
    python3 ieee_csv_logger.py --interval 120 --output ieee_geo_data.csv

    # Run once immediately (useful for cron jobs or testing)
    python3 ieee_csv_logger.py --run-once

    # Send CSV output to a hardware serial port (IEEE hardware interface)
    python3 ieee_csv_logger.py --serial-port /dev/ttyUSB0 --baudrate 9600
"""

from __future__ import annotations

import argparse
import base64
import csv
import io
import json
import os
import sys
import time
from datetime import datetime, timezone
import urllib.error
import urllib.parse
import urllib.request

DEFAULT_API_URL = os.getenv("CROWDVISION_API_URL", "http://localhost:8000/api/v1")
DEFAULT_OUTPUT_FILE = os.getenv("IEEE_OUTPUT_FILE", "ieee_people_count.csv")
DEFAULT_INTERVAL_SECONDS = int(os.getenv("IEEE_LOG_INTERVAL", "120"))  # 2 minutes
DEFAULT_AUTH = os.getenv("CROWDVISION_AUTH")  # "user:password" for a CrowdVision behind basic auth


CSV_HEADERS = [
    "Serial_Number",
    "Date",
    "Time",
    "Timestamp",
    "People_Count",
    "Camera_ID",
    "Location",
    "Latitude",
    "Longitude",
    "Count_Status",
    "Location_Source",
    "Captured_At",
    "Processed_At",
    "Exported_At",
    "Location_Fix_At",
    "Location_Accuracy_M",
]
DEFAULT_MAX_FIX_AGE_SECONDS = 120


class CsvSchemaError(Exception):
    """The existing file is not a CSV this logger wrote; appending would misalign it."""

_auth_header: str | None = None


def set_auth(credentials: str | None) -> None:
    """Send HTTP basic credentials ("user:password") with every API request."""
    global _auth_header
    _auth_header = "Basic " + base64.b64encode(credentials.encode()).decode() if credentials else None


def _get_json(url: str, timeout: float):
    headers = {"User-Agent": "IEEE-CSV-Logger/1.0"}
    if _auth_header:
        headers["Authorization"] = _auth_header
    with urllib.request.urlopen(urllib.request.Request(url, headers=headers), timeout=timeout) as resp:
        return json.loads(resp.read().decode("utf-8"))


def fetch_camera_location(api_url: str, camera_id: str) -> dict:
    """The camera's own recent GPS fix from the backend, or {} when there is none."""
    url = f"{api_url.rstrip('/')}/location/current?camera_id={urllib.parse.quote(camera_id)}"
    try:
        data = _get_json(url, timeout=3)
        return {
            "camera_id": data.get("camera_id"),
            "location": data.get("location") or "",
            "latitude": round(float(data["latitude"]), 6),
            "longitude": round(float(data["longitude"]), 6),
            "captured_at": float(data["captured_at"]),
            "accuracy_m": data.get("accuracy_m"),
        }
    except Exception:
        return {}


def resolve_current_location(
    api_url: str,
    camera_id: str,
    source: str,
    name: str | None,
    latitude: float | None,
    longitude: float | None,
    max_fix_age: float = DEFAULT_MAX_FIX_AGE_SECONDS,
    now: float | None = None,
) -> dict:
    """Where this camera is, from the one source chosen.

    "fixed" returns the surveyed position given at startup. "gps" returns this camera's own fix
    if it is fresh enough; otherwise the coordinates stay empty and the source says why. It never
    falls back to another source.
    """
    empty = {"location": name or "", "latitude": None, "longitude": None, "fix_at": None, "accuracy_m": None}
    if source == "fixed":
        return {**empty, "latitude": latitude, "longitude": longitude, "source": "surveyed"}
    fix = fetch_camera_location(api_url, camera_id)
    if not fix:
        return {**empty, "source": "none_unavailable"}
    if fix["camera_id"] != camera_id:
        return {**empty, "source": "none_other_camera"}
    if (time.time() if now is None else now) - fix["captured_at"] > max_fix_age:
        return {**empty, "source": "none_stale"}
    return {
        "location": name or fix["location"],
        "latitude": fix["latitude"],
        "longitude": fix["longitude"],
        "fix_at": _iso_utc(fix["captured_at"]),
        "accuracy_m": fix["accuracy_m"],
        "source": "browser_gps",
    }


def get_active_camera_id(api_url: str) -> str:
    """The first camera the backend lists, or "CAM" when it cannot be reached."""
    url = f"{api_url.rstrip('/')}/camera/list"
    try:
        data = _get_json(url, timeout=5)
        if isinstance(data, list) and data:
            return str(data[0].get("camera_id", "CAM"))
    except Exception as err:
        print(f"[Warning] Could not auto-detect camera from {url}: {err}", file=sys.stderr)
    return "CAM"


def _iso_utc(value) -> str | None:
    """An epoch-seconds capture time as ISO 8601 UTC; strings pass through; anything else is None."""
    if isinstance(value, bool) or value is None:
        return None
    if isinstance(value, (int, float)):
        return datetime.fromtimestamp(value, tz=timezone.utc).isoformat(timespec="milliseconds")
    return value if isinstance(value, str) else None


def fetch_people_count(api_url: str, camera_id: str) -> tuple[int | None, str, str | None, str | None]:
    """Current count, a status, and when the frame was captured and processed.

    Count is None with no current reading."""
    url = f"{api_url.rstrip('/')}/analytics/current?camera_id={urllib.parse.quote(camera_id)}&fresh=true"
    try:
        data = _get_json(url, timeout=5)
        count = data.get("people_count")
        if not isinstance(count, int) or isinstance(count, bool) or count < 0:
            return None, "invalid_reading", None, None
        status = "recording" if data.get("source_kind") == "file" else "ok"
        # Capture and processing times are separate fields. Without one its column stays empty
        # rather than showing the other time in its place.
        processed = data.get("processed_at", data.get("timestamp"))
        return count, status, _iso_utc(data.get("captured_at")), _iso_utc(processed)
    except urllib.error.HTTPError as err:
        status = {401: "unauthorized", 404: "camera_not_running", 409: "stale"}.get(
            err.code, f"http_{err.code}"
        )
        print(f"[Notice] No current count for '{camera_id}': {status}.", file=sys.stderr)
        return None, status, None, None
    except Exception as err:
        print(f"[Warning] Could not reach the analytics API ({err}).", file=sys.stderr)
        return None, "api_unreachable", None, None


def get_next_serial_number(filepath: str) -> int:
    """Calculate next auto-increment serial number based on existing CSV file rows."""
    if not os.path.exists(filepath):
        return 1
    
    try:
        with open(filepath, "r", encoding="utf-8") as f:
            reader = csv.reader(f)
            header = next(reader, None)
            if not header:
                return 1
            rows = [r for r in reader if r]
            if not rows:
                return 1
            last_row = rows[-1]
            if last_row and last_row[0].isdigit():
                return int(last_row[0]) + 1
    except Exception as err:
        print(f"[Warning] Error reading existing CSV serial number: {err}", file=sys.stderr)
    return 1


def initialize_csv(filepath: str) -> None:
    """Create the CSV, or check an existing one and add any newer columns.

    Raises CsvSchemaError, leaving the file untouched, when its header is not this logger's
    (or an older version of it) or a row does not have as many fields as its header.
    """
    if not os.path.exists(filepath) or os.path.getsize(filepath) == 0:
        dirname = os.path.dirname(filepath)
        if dirname:
            os.makedirs(dirname, exist_ok=True)
        # Owner-only: counts and locations of people are not for every account on the machine.
        fd = os.open(filepath, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        with os.fdopen(fd, "w", newline="", encoding="utf-8") as f:
            f.write(encode_row(CSV_HEADERS) + "\n")
        print(f"[Info] Initialized new CSV file: '{filepath}'", file=sys.stderr)
        return

    if os.stat(filepath).st_mode & 0o077:
        print(f"[Warning] '{filepath}' can be read by other accounts; consider chmod 600.", file=sys.stderr)
    try:
        with open(filepath, "r", encoding="utf-8", newline="") as f:
            rows = [r for r in csv.reader(f) if r]
    except (OSError, UnicodeDecodeError, csv.Error) as err:
        raise CsvSchemaError(f"'{filepath}' could not be read as CSV ({err}). Move it aside and start a new file.") from err
    header, body = rows[0], rows[1:]
    if header != CSV_HEADERS[: len(header)]:
        raise CsvSchemaError(
            f"'{filepath}' has columns {header}, which this logger did not write. "
            "Nothing was appended. Move it aside (or pass another --output) and start a new file."
        )
    bad = next((n for n, r in enumerate(body, start=2) if len(r) != len(header)), None)
    if bad is not None:
        raise CsvSchemaError(
            f"'{filepath}' line {bad} has {len(body[bad - 2])} fields for {len(header)} columns. "
            "Nothing was appended. Repair or move the file aside."
        )
    if header == CSV_HEADERS:
        return
    # An older version of this file: add the newest columns at the end, so no value moves.
    _rewrite(filepath, [r + [""] * (len(CSV_HEADERS) - len(r)) for r in body])
    print(f"[Info] Added the new columns to '{filepath}'.", file=sys.stderr)


def _rewrite(filepath: str, body: list[list]) -> None:
    """Replace the file in one step, keeping its permissions."""
    tmp = f"{filepath}.tmp"
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, os.stat(filepath).st_mode & 0o777)
    with os.fdopen(fd, "w", encoding="utf-8", newline="") as f:
        f.write(encode_row(CSV_HEADERS) + "\n")
        for r in body:
            f.write(encode_row(r) + "\n")
    os.replace(tmp, filepath)


def prune_older_than(filepath: str, days: float, now: datetime | None = None) -> int:
    """Delete rows exported more than `days` ago. Rows from before Exported_At existed are kept
    and reported, so nothing is deleted on a guess. Returns how many rows were deleted."""
    cutoff = (now or datetime.now(timezone.utc)).timestamp() - days * 86400
    with open(filepath, "r", encoding="utf-8", newline="") as f:
        body = [r for r in csv.reader(f) if r][1:]
    col = CSV_HEADERS.index("Exported_At")
    keep, undated = [], 0
    for r in body:
        if not r[col]:
            undated += 1
            keep.append(r)
        elif datetime.fromisoformat(r[col]).timestamp() >= cutoff:
            keep.append(r)
    if undated:
        print(f"[Notice] {undated} older rows have no Exported_At and were kept; delete them by hand if past retention.", file=sys.stderr)
    if len(keep) != len(body):
        _rewrite(filepath, keep)
    return len(body) - len(keep)


def encode_row(row: list) -> str:
    """One CSV line (no line ending). Quotes values that contain commas, so every output agrees."""
    buf = io.StringIO()
    csv.writer(buf, lineterminator="").writerow(["" if v is None else v for v in row])
    return buf.getvalue()


def log_entry(
    serial_no: int,
    people_count: int | None,
    count_status: str,
    camera_id: str,
    location: str,
    latitude: float | None,
    longitude: float | None,
    location_source: str,
    output_file: str,
    serial_connection=None,
    captured_at: str | None = None,
    processed_at: str | None = None,
    location_fix_at: str | None = None,
    location_accuracy_m: float | None = None,
) -> tuple[int, str]:
    """Write one entry to the CSV file, stdout and the optional serial port, all with the same encoding."""
    exported = datetime.now(timezone.utc)
    now = exported.astimezone()  # local time, the same instant
    row = [
        serial_no,
        now.strftime("%Y-%m-%d"),
        now.strftime("%H:%M:%S"),
        now.strftime("%Y-%m-%d %H:%M:%S"),
        people_count,
        camera_id,
        location,
        latitude,
        longitude,
        count_status,
        location_source,
        captured_at,
        processed_at,
        exported.isoformat(timespec="milliseconds"),
        location_fix_at,
        location_accuracy_m,
    ]
    csv_line = encode_row(row)

    with open(output_file, "a", newline="", encoding="utf-8") as f:
        f.write(csv_line + "\n")

    print(csv_line, flush=True)

    if serial_connection is not None:
        try:
            serial_connection.write((csv_line + "\r\n").encode("utf-8"))
            serial_connection.flush()
        except Exception as err:
            print(f"[Error] Failed to send data to serial port: {err}", file=sys.stderr)

    return serial_no + 1, csv_line


def main() -> None:
    parser = argparse.ArgumentParser(
        description="Log people detection count to CSV format every 2 minutes with dynamic geographical location for IEEE port integration."
    )
    parser.add_argument(
        "-o", "--output",
        default=DEFAULT_OUTPUT_FILE,
        help=f"Path to CSV output file (default: {DEFAULT_OUTPUT_FILE})"
    )
    parser.add_argument(
        "-i", "--interval",
        type=int,
        default=DEFAULT_INTERVAL_SECONDS,
        help=f"Logging interval in seconds (default: {DEFAULT_INTERVAL_SECONDS} seconds / 2 mins)"
    )
    parser.add_argument(
        "--api-url",
        default=DEFAULT_API_URL,
        help=f"CrowdVision backend API URL (default: {DEFAULT_API_URL})"
    )
    parser.add_argument(
        "--camera-id",
        default=None,
        help="Camera ID to fetch detection count for (default: auto-detect active camera)"
    )
    parser.add_argument(
        "-l", "--location",
        default=None,
        help="Location name (e.g. 'Campus Gate')."
    )
    parser.add_argument(
        "--location-source",
        choices=["fixed", "gps"],
        default="fixed",
        help="fixed: the surveyed --lat/--lon (or GEO_LATITUDE/GEO_LONGITUDE). "
        "gps: the camera's own recent fix, empty when there is none. Never mixed."
    )
    parser.add_argument(
        "--max-fix-age",
        type=float,
        default=DEFAULT_MAX_FIX_AGE_SECONDS,
        help=f"gps: a fix older than this many seconds is not used (default {DEFAULT_MAX_FIX_AGE_SECONDS})"
    )
    parser.add_argument(
        "--retain-days",
        type=float,
        default=None,
        help="Delete rows exported longer ago than this (the venue's approved retention). Default: keep all."
    )
    parser.add_argument(
        "--auth",
        default=DEFAULT_AUTH,
        help="user:password for a CrowdVision API behind basic auth (default: CROWDVISION_AUTH)"
    )
    parser.add_argument(
        "--lat", "--latitude",
        dest="latitude",
        type=float,
        default=None,
        help="Latitude coordinate (e.g. 18.5204)."
    )
    parser.add_argument(
        "--lon", "--longitude",
        dest="longitude",
        type=float,
        default=None,
        help="Longitude coordinate (e.g. 73.8567)."
    )
    parser.add_argument(
        "-p", "--serial-port",
        default=None,
        help="Optional hardware serial port (e.g. /dev/ttyUSB0 or COM3) for IEEE hardware port interface"
    )
    parser.add_argument(
        "-b", "--baudrate",
        type=int,
        default=9600,
        help="Serial port baud rate (default: 9600)"
    )
    parser.add_argument(
        "--run-once",
        action="store_true",
        help="Log a single reading immediately and exit"
    )
    parser.add_argument(
        "--no-immediate",
        action="store_true",
        help="Wait interval seconds before logging the first entry (default logs immediately on start)"
    )

    args = parser.parse_args()
    set_auth(args.auth)
    if args.location_source == "fixed":
        if args.latitude is None and os.getenv("GEO_LATITUDE"):
            args.latitude = float(os.environ["GEO_LATITUDE"])
            args.longitude = float(os.getenv("GEO_LONGITUDE", "nan"))
            args.location = args.location or os.getenv("GEO_LOCATION")
        if args.latitude is None or args.longitude is None or args.longitude != args.longitude:
            parser.error("--location-source fixed needs --lat and --lon (or GEO_LATITUDE and GEO_LONGITUDE)")
        if not (-90 <= args.latitude <= 90 and -180 <= args.longitude <= 180):
            parser.error("--lat must be within ±90 and --lon within ±180")

    # Initialize Serial Port connection if specified
    ser = None
    if args.serial_port:
        try:
            import serial  # pyserial
            ser = serial.Serial(args.serial_port, args.baudrate, timeout=2)
            print(f"[Info] Connected to Serial Port '{args.serial_port}' at {args.baudrate} baud.", file=sys.stderr)
        except ImportError:
            print("[Error] 'pyserial' package is not installed. Run 'pip install pyserial' to use --serial-port.", file=sys.stderr)
            sys.exit(1)
        except Exception as err:
            print(f"[Error] Failed to open serial port '{args.serial_port}': {err}", file=sys.stderr)
            sys.exit(1)

    # Check the file before anything else, so a wrong file is never appended to.
    try:
        initialize_csv(args.output)
        if args.retain_days is not None:
            prune_older_than(args.output, args.retain_days)
    except CsvSchemaError as err:
        print(f"[Error] {err}", file=sys.stderr)
        sys.exit(2)
    serial_no = get_next_serial_number(args.output)

    camera_id = args.camera_id or get_active_camera_id(args.api_url)

    def where() -> dict:
        return resolve_current_location(
            args.api_url, camera_id, args.location_source, args.location, args.latitude, args.longitude,
            args.max_fix_age,
        )

    def log_once(serial: int) -> int:
        count, count_status, captured_at, processed_at = fetch_people_count(args.api_url, camera_id)
        loc = where()
        serial, _ = log_entry(
            serial, count, count_status, camera_id, loc["location"], loc["latitude"], loc["longitude"],
            loc["source"], args.output, ser, captured_at, processed_at, loc["fix_at"], loc["accuracy_m"],
        )
        if args.retain_days is not None:
            prune_older_than(args.output, args.retain_days)
        return serial

    initial = where()

    print(f"=== IEEE People Count CSV Logger Started ===", file=sys.stderr)
    print(f" Output File : {os.path.abspath(args.output)}", file=sys.stderr)
    print(f" Camera ID   : {camera_id}", file=sys.stderr)
    print(f" Initial Loc : {initial['location'] or '-'} (Lat: {initial['latitude']}, Lon: {initial['longitude']}, from {initial['source']})", file=sys.stderr)
    print(f" Interval    : {args.interval} seconds ({args.interval / 60:.1f} mins)", file=sys.stderr)
    print(f" Starting S.No: {serial_no}", file=sys.stderr)
    print(f" Format      : {', '.join(CSV_HEADERS)}", file=sys.stderr)
    print(f"--------------------------------------------------", file=sys.stderr)

    if args.run_once:
        log_once(serial_no)
        print(f"[Info] Completed run-once task.", file=sys.stderr)
        return

    # Continuous Loop
    first_run = True
    try:
        while True:
            if not first_run or args.no_immediate:
                time.sleep(args.interval)
            first_run = False

            serial_no = log_once(serial_no)

    except KeyboardInterrupt:
        print("\n[Info] Logger stopped by user (Ctrl+C). Exiting cleanly.", file=sys.stderr)
    finally:
        if ser and ser.is_open:
            ser.close()


if __name__ == "__main__":
    main()
