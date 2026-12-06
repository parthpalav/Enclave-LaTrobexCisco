"""Per-camera upload tokens.

A token is bound to one camera id, so a device can only push frames as itself.
Only SHA-256 hashes are kept on disk. Tokens are issued by POST /api/enroll,
which the reverse proxy keeps behind the operator login.

A revoked camera stays refused, even with REQUIRE_CAMERA_TOKENS off, until an
operator enrolls it again. Rotations and revocations are saved before they take
effect, and a CAMERA_TOKENS seed never overrides what the file already says.
"""

import hashlib
import hmac
import json
import os
import secrets
import threading
import time


def _hash(token: str) -> str:
    return hashlib.sha256(token.encode()).hexdigest()


class CameraTokens:
    def __init__(self, path: str, seed: str = ""):
        self.path = path
        self.lock = threading.Lock()
        self.records = {}  # camera_id -> {"hash", "enrolled_at", "revoked", "seeded"}
        try:
            with open(path) as f:
                for cam_id, value in json.load(f).items():
                    # Older files stored only the hash.
                    self.records[cam_id] = value if isinstance(value, dict) else {
                        "hash": value, "enrolled_at": None, "revoked": False, "seeded": False}
        except FileNotFoundError:
            pass
        # CAMERA_TOKENS="cam_a:token1,cam_b:token2" pre-enrolls fixed devices the file does not know yet.
        for pair in filter(None, (p.strip() for p in seed.split(","))):
            cam_id, _, token = pair.partition(":")
            if not cam_id or not token:
                raise ValueError("CAMERA_TOKENS must look like camera_id:token,camera_id:token")
            self.records.setdefault(
                cam_id, {"hash": _hash(token), "enrolled_at": None, "revoked": False, "seeded": True})

    def _save(self, records: dict) -> None:
        os.makedirs(os.path.dirname(self.path) or ".", exist_ok=True)
        tmp = f"{self.path}.tmp"
        with open(tmp, "w") as f:
            json.dump(records, f)
        os.replace(tmp, self.path)

    def _change(self, camera_id: str, record: dict) -> None:
        """Write the new state first; memory changes only once the file has it."""
        with self.lock:
            records = {**self.records, camera_id: record}
            self._save(records)
            self.records = records

    def enroll(self, camera_id: str) -> str:
        """Issue a new token for a camera, replacing (rotating) any earlier or revoked one."""
        token = secrets.token_urlsafe(24)
        self._change(camera_id, {"hash": _hash(token), "enrolled_at": time.time(), "revoked": False, "seeded": False})
        return token

    def revoke(self, camera_id: str) -> None:
        """Refuse this camera id until it is enrolled again."""
        self._change(camera_id, {**self.records.get(camera_id, {}), "hash": None, "revoked": True})

    def is_enrolled(self, camera_id: str) -> bool:
        return camera_id in self.records

    def is_revoked(self, camera_id: str) -> bool:
        return bool(self.records.get(camera_id, {}).get("revoked"))

    def check(self, camera_id: str, token) -> bool:
        expected = self.records.get(camera_id, {}).get("hash")
        return bool(expected and isinstance(token, str) and hmac.compare_digest(expected, _hash(token)))

    def inventory(self) -> list[dict]:
        return [
            {"camera_id": cam_id, "enrolled_at": r.get("enrolled_at"), "revoked": bool(r.get("revoked")),
             "seeded": bool(r.get("seeded"))}
            for cam_id, r in sorted(self.records.items())
        ]
