"""Per-camera upload tokens.

A token is bound to one camera id, so a device can only push frames as itself.
Only SHA-256 hashes are kept on disk. Tokens are issued by POST /api/enroll,
which the reverse proxy keeps behind the operator login.
"""

import hashlib
import hmac
import json
import os
import secrets
import threading


def _hash(token: str) -> str:
    return hashlib.sha256(token.encode()).hexdigest()


class CameraTokens:
    def __init__(self, path: str, seed: str = ""):
        self.path = path
        self.lock = threading.Lock()
        self.hashes = {}
        try:
            with open(path) as f:
                self.hashes = json.load(f)
        except FileNotFoundError:
            pass
        # CAMERA_TOKENS="cam_a:token1,cam_b:token2" pre-enrolls fixed devices.
        for pair in filter(None, (p.strip() for p in seed.split(","))):
            cam_id, _, token = pair.partition(":")
            if not cam_id or not token:
                raise ValueError("CAMERA_TOKENS must look like camera_id:token,camera_id:token")
            self.hashes[cam_id] = _hash(token)

    def enroll(self, camera_id: str) -> str:
        """Issue a new token for a camera, replacing any earlier one."""
        token = secrets.token_urlsafe(24)
        with self.lock:
            self.hashes[camera_id] = _hash(token)
            os.makedirs(os.path.dirname(self.path) or ".", exist_ok=True)
            tmp = f"{self.path}.tmp"
            with open(tmp, "w") as f:
                json.dump(self.hashes, f)
            os.replace(tmp, self.path)
        return token

    def is_enrolled(self, camera_id: str) -> bool:
        return camera_id in self.hashes

    def check(self, camera_id: str, token) -> bool:
        expected = self.hashes.get(camera_id)
        return bool(expected and isinstance(token, str) and hmac.compare_digest(expected, _hash(token)))
