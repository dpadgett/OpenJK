#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DED_BIN="${ROOT_DIR}/build-ded/openjkded.x86_64"
GAME_SO_DIR="${ROOT_DIR}/build-ded"
BASE_ASSETS_DIR="${BASE_ASSETS_DIR:-/home/jkashared}"
HTTP_PORT="${HTTP_PORT:-8080}"
WT_PORT="${WT_PORT:-4433}"
GAME_PORT="${GAME_PORT:-29070}"
WT_PROXY_PORT="${WT_PROXY_PORT:-29071}"
MAP_NAME="${MAP_NAME:-mp/ffa3}"
SV_PURE="${SV_PURE:-1}"

if [[ ! -x "${DED_BIN}" ]]; then
  echo "Building openjkded first..."
  "${ROOT_DIR}/scripts/build_ded.sh"
fi

# Create a clean staging fs_basepath with symlinks to assets0..3.pk3 + our built jampgamex86_64.so
STAGE_DIR="$(mktemp -d /tmp/openjk-ded-stage.XXXXXX)"
mkdir -p "${STAGE_DIR}/base"
for pk in assets0.pk3 assets1.pk3 assets2.pk3 assets3.pk3; do
  if [[ -f "${BASE_ASSETS_DIR}/${pk}" ]]; then
    ln -sf "${BASE_ASSETS_DIR}/${pk}" "${STAGE_DIR}/base/${pk}"
  fi
done
ln -sf "${GAME_SO_DIR}/base/jampgamex86_64.so" "${STAGE_DIR}/base/jampgamex86_64.so"

PIDS=()
cleanup() {
  for pid in "${PIDS[@]:-}"; do
    kill "${pid}" 2>/dev/null || true
  done
  rm -rf "${STAGE_DIR}"
}
trap cleanup EXIT INT TERM

echo "Starting openjkded (UDP :${GAME_PORT}, wtProxy loopback 127.0.0.1:${WT_PROXY_PORT}, sv_pure=${SV_PURE}, map=${MAP_NAME})..."
"${DED_BIN}" \
  +set dedicated 1 \
  +set fs_basepath "${STAGE_DIR}" \
  +set fs_homepath "${STAGE_DIR}" \
  +set net_port "${GAME_PORT}" \
  +set net_wtProxyPort "${WT_PROXY_PORT}" \
  +set sv_pure "${SV_PURE}" \
  +set sv_hostname "OpenJK WebTransport MVP" \
  +set g_gametype 0 \
  +map "${MAP_NAME}" &
PIDS+=($!)

echo "Starting WebTransport sidecar (UDP 127.0.0.1:${WT_PORT} -> 127.0.0.1:${WT_PROXY_PORT})..."
python3 "${ROOT_DIR}/web/wt_sidecar.py" \
  --host 127.0.0.1 \
  --port "${WT_PORT}" \
  --route "${GAME_PORT}=127.0.0.1:${WT_PROXY_PORT}" \
  --default-target "127.0.0.1:${WT_PROXY_PORT}" &
PIDS+=($!)

sleep 1

echo "Starting HTTP web client server on http://127.0.0.1:${HTTP_PORT}/play.html ..."
python3 "${ROOT_DIR}/web/server.py" \
  --host 127.0.0.1 \
  --port "${HTTP_PORT}" \
  --wt-url "https://127.0.0.1:${WT_PORT}/jk/${GAME_PORT}" \
  --wt-server "127.0.0.1:${GAME_PORT}" &
PIDS+=($!)

echo ""
echo "================================================================="
echo "  OpenJK Live Web Client MVP is running!"
echo "  Open: http://127.0.0.1:${HTTP_PORT}/play.html"
echo "  Auto-connect: http://127.0.0.1:${HTTP_PORT}/play.html?autoconnect=1"
echo "  Press Ctrl+C to stop all processes."
echo "================================================================="
wait
