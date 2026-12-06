#!/usr/bin/env python3
"""IEEE CSV Data Logger for Crowd Density & People Detection.

This script logs people detection analytics from the CrowdVision engine at regular
intervals (default: every 2 minutes / 120 seconds) along with dynamic geographical location data.

CSV Format:
    Serial Number, Date, Time, Timestamp, People Count, Camera ID, Location, Latitude, Longitude,
    Count Status, Location Source

    People Count is empty when no current reading was available (Count Status says why);
    it is never written as 0. Location fields are empty when no location source is known.
    The same CSV encoding is used for the file, stdout and the serial port.

Features:
    - Auto-increments serial numbers.
    - Generates date (YYYY-MM-DD) and time (HH:MM:SS).
    - Logs people count fetched from live CrowdVision backend API.
    - Uses the camera's own recent GPS fix when the dashboard reported one, else the location you pass.
    - Appends data to a CSV file every 2 minutes.
    - Prints CSV data to stdout for piping to serial ports or external IEEE interfaces.
    - Optional direct Serial Port support (via pySerial) to transmit data to IEEE hardware ports.

Usage:
    # Run continuous logger with dynamic location detection (every 2 minutes)
    python3 ieee_csv_logger.py

    # Specify custom location coordinates and location name
    python3 ieee_csv_logger.py --location "Main Gate Campus" --lat 18.5204 --lon 73.8567

    # Specify custom interval (120 seconds) and custom output file
    python3 ieee_csv_logger.py --interval 120 --output ieee_geo_data.csv

    # Run once immediately (useful for cron jobs or testing)
    python3 ieee_csv_logger.py --run-once

    # Send CSV output to a hardware serial port (IEEE hardware interface)
    python3 ieee_csv_logger.py --serial-port /dev/ttyUSB0 --baudrate 9600
"""

from __future__ import annotations

import argparse
import csv
import io
import json
import os
import sys
import time
from datetime import datetime
import urllib.error
import urllib.parse
import urllib.request

DEFAULT_API_URL = os.getenv("CROWDVISION_API_URL", "http://localhost:8000/api/v1")
DEFAULT_OUTPUT_FILE = os.getenv("IEEE_OUTPUT_FILE", "ieee_people_count.csv")
DEFAULT_INTERVAL_SECONDS = int(os.getenv("IEEE_LOG_INTERVAL", "120"))  # 2 minutes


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
]


def fetch_camera_location(api_url: str, camera_id: str) -> dict:
    """The camera's own recent GPS fix from the backend, or {} when there is none."""
    url = f"{api_url.rstrip('/')}/location/current?camera_id={urllib.parse.quote(camera_id)}"
    try:
        req = urllib.request.Request(url, headers={"User-Agent": "IEEE-CSV-Logger/1.0"})
        with urllib.request.urlopen(req, timeout=3) as resp:
            data = json.loads(resp.read().decode("utf-8"))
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
    cli_loc: str | None,
    cli_lat: float | None,
    cli_lon: float | None,
    cam_meta: dict,
) -> tuple[str, float | None, float | None, str]:
    """Where this camera is, and where that came from.

    Priority: CLI arguments > the camera's recent GPS fix > saved camera metadata > GEO_* env vars.
    With none of them the location is left empty rather than guessed (no IP geolocation).
    """
    if cli_lat is not None and cli_lon is not None:
        return cli_loc or "", cli_lat, cli_lon, "cli"
    fix = fetch_camera_location(api_url, camera_id)
    if fix:
        return cli_loc or fix["location"], fix["latitude"], fix["longitude"], "camera_gps"
    if cam_meta.get("latitude") is not None and cam_meta.get("longitude") is not None:
        return cli_loc or cam_meta.get("location") or "", cam_meta["latitude"], cam_meta["longitude"], "camera_config"
    env_lat, env_lon = os.getenv("GEO_LATITUDE"), os.getenv("GEO_LONGITUDE")
    if env_lat and env_lon:
        return cli_loc or os.getenv("GEO_LOCATION", ""), float(env_lat), float(env_lon), "env"
    return cli_loc or "", None, None, "unknown"


def get_active_camera_id(api_url: str) -> tuple[str, dict]:
    """Fetch active camera_id and optional location metadata from backend API."""
    url = f"{api_url.rstrip('/')}/camera/list"
    try:
        req = urllib.request.Request(url, headers={"User-Agent": "IEEE-CSV-Logger/1.0"})
        with urllib.request.urlopen(req, timeout=5) as resp:
            if resp.status == 200:
                data = json.loads(resp.read().decode("utf-8"))
                if isinstance(data, list) and len(data) > 0:
                    cam = data[0]
                    cam_id = str(cam.get("camera_id", "CAM"))
                    meta = {
                        "location": cam.get("location"),
                        "latitude": cam.get("latitude"),
                        "longitude": cam.get("longitude"),
                    }
                    return cam_id, meta
    except Exception as err:
        print(f"[Warning] Could not auto-detect camera from {url}: {err}", file=sys.stderr)
    return "CAM", {}


def fetch_people_count(api_url: str, camera_id: str) -> tuple[int | None, str]:
    """Current people count and a status. The count is None whenever no current reading exists."""
    url = f"{api_url.rstrip('/')}/analytics/current?camera_id={urllib.parse.quote(camera_id)}&fresh=true"
    try:
        req = urllib.request.Request(url, headers={"User-Agent": "IEEE-CSV-Logger/1.0"})
        with urllib.request.urlopen(req, timeout=5) as resp:
            data = json.loads(resp.read().decode("utf-8"))
            count = data.get("people_count")
            if not isinstance(count, int):
                return None, "invalid_reading"
            return count, "recording" if data.get("source_kind") == "file" else "ok"
    except urllib.error.HTTPError as err:
        status = {404: "camera_not_running", 409: "camera_not_streaming"}.get(err.code, f"http_{err.code}")
        print(f"[Notice] No current count for '{camera_id}': {status}.", file=sys.stderr)
        return None, status
    except Exception as err:
        print(f"[Warning] Could not reach the analytics API ({err}).", file=sys.stderr)
        return None, "api_unreachable"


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
            if not header or any(h not in header for h in CSV_HEADERS):
                with open(filepath, "r", encoding="utf-8") as f:
                    lines = f.readlines()
                lines[0] = encode_row(CSV_HEADERS) + "\n"
                with open(filepath, "w", encoding="utf-8") as f:
                    f.writelines(lines)
                print(f"[Info] Updated CSV header in '{filepath}' to include location fields.", file=sys.stderr)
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
        help="Geographical location name (e.g. 'Campus Gate'). Defaults to dynamic location."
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

    # Determine Camera ID & location metadata
    camera_id = args.camera_id
    cam_meta = {}
    if not camera_id:
        camera_id, cam_meta = get_active_camera_id(args.api_url)

    # Resolve initial location
    location_name, latitude, longitude, location_source = resolve_current_location(
        args.api_url, camera_id, args.location, args.latitude, args.longitude, cam_meta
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
        count, count_status = fetch_people_count(args.api_url, camera_id)
        location_name, latitude, longitude, location_source = resolve_current_location(
            args.api_url, camera_id, args.location, args.latitude, args.longitude, cam_meta
        )
        log_entry(serial_no, count, count_status, camera_id, location_name, latitude, longitude,
                  location_source, args.output, ser)
        print(f"[Info] Completed run-once task.", file=sys.stderr)
        return

    # Continuous Loop
    first_run = True
    try:
        while True:
            if not first_run or args.no_immediate:
                time.sleep(args.interval)
            first_run = False

            count, count_status = fetch_people_count(args.api_url, camera_id)
            location_name, latitude, longitude, location_source = resolve_current_location(
                args.api_url, camera_id, args.location, args.latitude, args.longitude, cam_meta
            )
            serial_no, _ = log_entry(
                serial_no, count, count_status, camera_id, location_name, latitude, longitude,
                location_source, args.output, ser,
            )

    except KeyboardInterrupt:
        print("\n[Info] Logger stopped by user (Ctrl+C). Exiting cleanly.", file=sys.stderr)
    finally:
        if ser and ser.is_open:
            ser.close()


if __name__ == "__main__":
    main()
