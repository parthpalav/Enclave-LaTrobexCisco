#!/usr/bin/env python3
"""IEEE CSV Data Logger for Crowd Density & People Detection.

This script logs people detection analytics from the CrowdVision engine at regular
intervals (default: every 2 minutes / 120 seconds) along with dynamic geographical location data.

CSV Format:
    Serial Number, Date, Time, Timestamp, People Count, Camera ID, Location, Latitude, Longitude,
    Count Status, Location Source, Captured At

    People Count is empty when no current reading was available (Count Status says why);
    it is never written as 0. Captured At is when the camera took the frame behind the count.
    The location comes from exactly one source you choose (--location-source): "fixed" uses
    --lat/--lon (or GEO_LATITUDE/GEO_LONGITUDE), "gps" uses the camera's own recent fix and is
    left empty when there is none. One never stands in for the other.
    The same CSV encoding is used for the file, stdout and the serial port.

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
]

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
            "location": data.get("location") or "",
            "latitude": round(float(data["latitude"]), 6),
            "longitude": round(float(data["longitude"]), 6),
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
) -> tuple[str, float | None, float | None, str]:
    """Where this camera is, from the one source chosen.

    "fixed" returns the surveyed position given at startup. "gps" returns the camera's recent
    fix, or empty fields with source "gps_unavailable"; it never falls back to another source.
    """
    if source == "fixed":
        return name or "", latitude, longitude, "fixed"
    fix = fetch_camera_location(api_url, camera_id)
    if fix:
        return name or fix["location"], fix["latitude"], fix["longitude"], "camera_gps"
    return name or "", None, None, "gps_unavailable"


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


def fetch_people_count(api_url: str, camera_id: str) -> tuple[int | None, str, str | None]:
    """Current count, a status and when the frame was captured. Count is None with no current reading."""
    url = f"{api_url.rstrip('/')}/analytics/current?camera_id={urllib.parse.quote(camera_id)}&fresh=true"
    try:
        data = _get_json(url, timeout=5)
        count = data.get("people_count")
        if not isinstance(count, int):
            return None, "invalid_reading", None
        status = "recording" if data.get("source_kind") == "file" else "ok"
        # "timestamp" is when the engine processed the frame; the capture time is its own field.
        # Without one the column stays empty rather than showing the processing time as capture time.
        return count, status, _iso_utc(data.get("captured_at"))
    except urllib.error.HTTPError as err:
        status = {401: "unauthorized", 404: "camera_not_running", 409: "camera_not_streaming"}.get(
            err.code, f"http_{err.code}"
        )
        print(f"[Notice] No current count for '{camera_id}': {status}.", file=sys.stderr)
        return None, status, None
    except Exception as err:
        print(f"[Warning] Could not reach the analytics API ({err}).", file=sys.stderr)
        return None, "api_unreachable", None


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
    """Initialize or upgrade CSV file with standard headers if missing or outdated."""
    file_exists = os.path.exists(filepath) and os.path.getsize(filepath) > 0
    if not file_exists:
        dirname = os.path.dirname(filepath)
        if dirname:
            os.makedirs(dirname, exist_ok=True)

        with open(filepath, "w", newline="", encoding="utf-8") as f:
            writer = csv.writer(f)
            writer.writerow(CSV_HEADERS)
        print(f"[Info] Initialized new CSV file: '{filepath}'", file=sys.stderr)
    else:
        try:
            with open(filepath, "r", encoding="utf-8") as f:
                reader = csv.reader(f)
                header = next(reader, None)
            if header != CSV_HEADERS:
                if header and header != CSV_HEADERS[: len(header)]:
                    raise ValueError(f"unrecognised columns {header}; move the file aside and start a new one")
                # Older files lack the newest columns: pad every row so columns stay aligned.
                with open(filepath, "r", encoding="utf-8", newline="") as f:
                    rows = [r for r in csv.reader(f) if r][1:]
                tmp = f"{filepath}.tmp"
                with open(tmp, "w", encoding="utf-8", newline="") as f:
                    f.write(encode_row(CSV_HEADERS) + "\n")
                    for r in rows:
                        f.write(encode_row(r + [""] * (len(CSV_HEADERS) - len(r))) + "\n")
                os.replace(tmp, filepath)
                print(f"[Info] Added the new columns to '{filepath}'.", file=sys.stderr)
        except Exception as err:
            print(f"[Warning] Error verifying CSV header in '{filepath}': {err}", file=sys.stderr)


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
) -> tuple[int, str]:
    """Write one entry to the CSV file, stdout and the optional serial port, all with the same encoding."""
    now = datetime.now()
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

    camera_id = args.camera_id or get_active_camera_id(args.api_url)

    # Resolve initial location
    location_name, latitude, longitude, location_source = resolve_current_location(
        args.api_url, camera_id, args.location_source, args.location, args.latitude, args.longitude
    )

    # Prepare CSV file
    initialize_csv(args.output)
    serial_no = get_next_serial_number(args.output)

    print(f"=== IEEE People Count CSV Logger Started ===", file=sys.stderr)
    print(f" Output File : {os.path.abspath(args.output)}", file=sys.stderr)
    print(f" Camera ID   : {camera_id}", file=sys.stderr)
    print(f" Initial Loc : {location_name or '-'} (Lat: {latitude}, Lon: {longitude}, from {location_source})", file=sys.stderr)
    print(f" Interval    : {args.interval} seconds ({args.interval / 60:.1f} mins)", file=sys.stderr)
    print(f" Starting S.No: {serial_no}", file=sys.stderr)
    print(f" Format      : {', '.join(CSV_HEADERS)}", file=sys.stderr)
    print(f"--------------------------------------------------", file=sys.stderr)

    if args.run_once:
        count, count_status, captured_at = fetch_people_count(args.api_url, camera_id)
        location_name, latitude, longitude, location_source = resolve_current_location(
            args.api_url, camera_id, args.location_source, args.location, args.latitude, args.longitude
        )
        log_entry(serial_no, count, count_status, camera_id, location_name, latitude, longitude,
                  location_source, args.output, ser, captured_at)
        print(f"[Info] Completed run-once task.", file=sys.stderr)
        return

    # Continuous Loop
    first_run = True
    try:
        while True:
            if not first_run or args.no_immediate:
                time.sleep(args.interval)
            first_run = False

            count, count_status, captured_at = fetch_people_count(args.api_url, camera_id)
            location_name, latitude, longitude, location_source = resolve_current_location(
                args.api_url, camera_id, args.location_source, args.location, args.latitude, args.longitude
            )
            serial_no, _ = log_entry(
                serial_no, count, count_status, camera_id, location_name, latitude, longitude,
                location_source, args.output, ser, captured_at,
            )

    except KeyboardInterrupt:
        print("\n[Info] Logger stopped by user (Ctrl+C). Exiting cleanly.", file=sys.stderr)
    finally:
        if ser and ser.is_open:
            ser.close()


if __name__ == "__main__":
    main()
