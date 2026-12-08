#!/usr/bin/env bash
# Release check (T14): build the six-service stack in a disposable Compose project, record what was
# tested, run the browser check in Chromium, Firefox and WebKit, then the container restore drill.
# Drills only: LIVE_ALERTS is forced off and every secret is a throwaway.
#
#   scripts/release-check.sh                 # everything, then tear down
#   KEEP_STACK=1 scripts/release-check.sh    # leave the stack up to inspect
#   OUT=release-evidence scripts/release-check.sh
set -euo pipefail

ROOT=$(cd "$(dirname "$0")/.." && pwd)
OUT=$(mkdir -p "${OUT:-$ROOT/release-evidence}" && cd "${OUT:-$ROOT/release-evidence}" && pwd)
WORK=$(mktemp -d)
PROJECT=${PROJECT:-crowdshield-check-$$}
export CI_HTTPS_PORT=${CI_HTTPS_PORT:-8443}
export BASE_URL="https://localhost:$CI_HTTPS_PORT"
export OPERATOR_PASSWORD=scratch-drill-pw
export ALL_CLEAR_SECONDS=20
export CI_VENUE_FILE="$WORK/venue.json"
# A shell string, because the browser check and the drill run it too; paths are quoted for folders with spaces.
export STACK_COMPOSE="docker compose -p $PROJECT -f '$ROOT/deploy/compose.yaml' -f '$ROOT/deploy/compose.ci.yaml' --env-file '$WORK/.env'"
dc() { eval "$STACK_COMPOSE \"\$@\""; }

cleanup() {
  dc logs --no-color >"$OUT/stack.log" 2>&1 || true
  if [ "${KEEP_STACK:-}" = 1 ]; then echo "Stack left up: $STACK_COMPOSE"; else dc down -v --remove-orphans >/dev/null 2>&1 || true; rm -rf "$WORK"; fi
}
trap cleanup EXIT

# Throwaway configuration. The venue is the shipped file with a 20 s all-clear so the expiry check is quick.
HASH=$(docker run --rm caddy:2-alpine caddy hash-password --plaintext "scratch-camera-admin-$$")
cat >"$WORK/.env" <<EOF
SITE_ADDRESS=localhost
OPERATOR_PASSWORD=$OPERATOR_PASSWORD
LIVE_ALERTS=disabled
CROWDSHIELD_SECRET=$(openssl rand -hex 32)
POSTGRES_PASSWORD=scratch-pg-$(openssl rand -hex 8)
CAMERA_ADMIN_HASH='$HASH'
EOF
node -e 'const v=require(process.argv[1]); v.allClearSeconds=Number(process.argv[3]); require("fs").writeFileSync(process.argv[2], JSON.stringify(v, null, 2))' \
  "$ROOT/server/config/venue.json" "$CI_VENUE_FILE" "$ALL_CLEAR_SECONDS"
if git -C "$ROOT" cat-file -e 985102e:server/config/venue.json 2>/dev/null; then
  git -C "$ROOT" show 985102e:server/config/venue.json >"$WORK/legacy-venue.json"
  export LEGACY_VENUE="$WORK/legacy-venue.json"
fi

echo "== deployment report (venue, operators, screens, camera, routes, secrets)"
node "$ROOT/server/scripts/validate-deployment.js" --env "$WORK/.env" --venue "$CI_VENUE_FILE" | tee "$OUT/deployment-report.txt"

echo "== build and start $PROJECT"
dc build
dc up -d --wait --wait-timeout 600

echo "== record what is under test"
dc config --no-interpolate >"$WORK/compose.resolved.yaml"
{
  echo "{"
  echo "  \"commit\": \"$(git -C "$ROOT" rev-parse HEAD)\","
  echo "  \"worktreeClean\": $([ -z "$(git -C "$ROOT" status --porcelain)" ] && echo true || echo false),"
  echo "  \"checkedAt\": \"$(date -u +%Y-%m-%dT%H:%M:%SZ)\","
  echo "  \"images\": {"
  first=1
  for svc in $(dc config --services | sort); do
    id=$(docker inspect --format '{{.Image}}' "$(dc ps -q "$svc")")
    ref=$(docker inspect --format '{{.Config.Image}}' "$(dc ps -q "$svc")")
    [ $first = 1 ] || echo ","
    printf '    "%s": { "image": "%s", "id": "%s" }' "$svc" "$ref" "$id"
    first=0
  done
  echo ""
  echo "  },"
  echo "  \"configSha256\": {"
  echo "    \"compose (uninterpolated, with CI overlay)\": \"$(shasum -a 256 <"$WORK/compose.resolved.yaml" | cut -d' ' -f1)\","
  echo "    \"deploy/Caddyfile\": \"$(shasum -a 256 <"$ROOT/deploy/Caddyfile" | cut -d' ' -f1)\","
  echo "    \"server/config/venue.json\": \"$(shasum -a 256 <"$ROOT/server/config/venue.json" | cut -d' ' -f1)\""
  echo "  }"
  echo "}"
} >"$OUT/release-manifest.json"
cat "$OUT/release-manifest.json"

echo "== HTTPS with Caddy's local CA"
dc exec -T caddy cat /data/caddy/pki/authorities/local/root.crt >"$WORK/caddy-root.crt"
export NODE_EXTRA_CA_CERTS="$WORK/caddy-root.crt"
curl -fsS --cacert "$WORK/caddy-root.crt" "$BASE_URL/relay/health" >/dev/null
curl -fsS --cacert "$WORK/caddy-root.crt" "$BASE_URL/api/v1/health" -u "operator:scratch-camera-admin-$$" | tee "$OUT/crowdvision-health.json"
echo

echo "== protected CSV export through HTTPS"
log_csv() { SSL_CERT_FILE="$WORK/caddy-root.crt" python3 "$ROOT/Crowd-density_Heatmap/ieee_csv_logger.py" --run-once \
  --api-url "$BASE_URL/api/v1" --camera-id cam-1 --lat -37.72 --lon 145.05 --location "Release check" "$@" 2>/dev/null; }
log_csv --output "$WORK/export.csv" --auth "operator:scratch-camera-admin-$$" >/dev/null
log_csv --output "$WORK/export.csv" >/dev/null
# Signed in: the engine answers (no camera runs here, so no count). Without the login: refused, never a 0.
python3 - "$WORK/export.csv" <<'PY' | tee "$OUT/csv-export.txt"
import csv, sys
rows = list(csv.DictReader(open(sys.argv[1])))
assert [r["Count_Status"] for r in rows] == ["camera_not_running", "unauthorized"], rows
assert all(r["People_Count"] == "" and r["Exported_At"] and r["Location_Source"] == "surveyed" for r in rows), rows
print("csv export: signed-in and refused rows written as expected:", [r["Count_Status"] for r in rows])
PY

echo "== browsers"
(cd "$ROOT/e2e" && REPORT_DIR="$OUT/playwright-report" npx playwright test ${PLAYWRIGHT_ARGS:-})

echo "== control-room state survives replacement, backup and restore"
cr_sum() { dc exec -T control-room sh -c 'sha256sum /data/cctv_device_slots.json /data/camera_calibrations.json'; }
before=$(cr_sum)
dc cp control-room:/data "$WORK/control-room-backup"
dc up -d --force-recreate --no-deps --wait control-room
[ "$(cr_sum)" = "$before" ] || { echo "control-room state changed when the container was replaced"; exit 1; }
dc exec -T control-room sh -c 'echo "{}" > /data/camera_calibrations.json'
dc cp "$WORK/control-room-backup/camera_calibrations.json" control-room:/data/camera_calibrations.json
[ "$(cr_sum)" = "$before" ] || { echo "control-room state did not come back from the backup"; exit 1; }
echo "$before" | tee "$OUT/control-room-state.txt"

echo "== restore drill"
node "$ROOT/e2e/restore-drill.mjs" | tee "$OUT/restore-drill.log"

echo "== release check passed; evidence in $OUT"
