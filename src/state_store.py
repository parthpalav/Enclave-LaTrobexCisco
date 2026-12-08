"""Where the control room keeps state that must outlive its container: slot assignments and
floor calibrations. CONTROL_ROOM_STATE_DIR points at the backed-up volume (Compose sets /data);
without it, files stay in the repository's data/ folder for local development."""

import json
import os
import shutil
import time

BUNDLED_DIR = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "data")


def state_file(name: str) -> str:
    """Path of one state file. The first time, the copy shipped with the app seeds it, so an
    upgrade keeps the approved floor plan instead of starting blank."""
    state_dir = os.environ.get("CONTROL_ROOM_STATE_DIR") or BUNDLED_DIR
    path = os.path.join(state_dir, name)
    bundled = os.path.join(BUNDLED_DIR, name)
    if not os.path.exists(path) and os.path.abspath(path) != os.path.abspath(bundled) and os.path.exists(bundled):
        os.makedirs(state_dir, exist_ok=True)
        shutil.copyfile(bundled, path)
    return path


def read_json(path: str, valid) -> object:
    """The saved value, or None if there is none. An empty, unreadable or wrongly shaped file is
    moved aside, never overwritten, so a bad save can not silently erase the approved setup."""
    if not os.path.exists(path):
        return None
    try:
        with open(path, "r", encoding="utf-8") as handle:
            data = json.load(handle)
        if valid(data):
            return data
        reason = "unexpected structure"
    except (OSError, ValueError) as exc:
        reason = str(exc) or type(exc).__name__
    aside = f"{path}.bad-{int(time.time())}"
    try:
        os.replace(path, aside)
    except OSError:
        aside = "(could not move it)"
    print(f"[State] {path} could not be used ({reason}); kept as {aside}")
    return None


def write_json(path: str, data) -> None:
    """Write all or nothing: a crash mid-save leaves the previous file in place."""
    os.makedirs(os.path.dirname(path), exist_ok=True)
    temporary = path + ".tmp"
    with open(temporary, "w", encoding="utf-8") as handle:
        json.dump(data, handle, indent=2)
        handle.flush()
        os.fsync(handle.fileno())
    os.replace(temporary, path)
