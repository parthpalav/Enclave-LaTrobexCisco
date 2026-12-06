#!/usr/bin/env bash
# Downloads the pinned YOLO weights used by both camera engines and checks the hash.
set -euo pipefail

DEST="${1:-$(cd "$(dirname "$0")/.." && pwd)}"
URL="https://github.com/ultralytics/assets/releases/download/v8.3.0/yolov8s.pt"
SHA256="1f47a78bf100391c2a140b7ac73a1caae18c32779be7d310658112f7ac9aa78a"
OUT="$DEST/yolov8s.pt"

if [ -f "$OUT" ] && echo "$SHA256  $OUT" | shasum -a 256 -c - >/dev/null 2>&1; then
  echo "yolov8s.pt already present and verified"
  exit 0
fi

curl -fsSL -o "$OUT.part" "$URL"
echo "$SHA256  $OUT.part" | shasum -a 256 -c - >/dev/null || { echo "checksum mismatch" >&2; rm -f "$OUT.part"; exit 1; }
mv "$OUT.part" "$OUT"
echo "saved verified weights to $OUT"
