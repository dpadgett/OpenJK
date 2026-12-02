#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
BUILD_DIR="${ROOT_DIR}/build-ded"
BUILD_DED_WT="${BUILD_DED_WT:-OFF}"

for arg in "$@"; do
  case "$arg" in
    --webtransport) BUILD_DED_WT="ON" ;;
    --no-webtransport) BUILD_DED_WT="OFF" ;;
    *) echo "Usage: $0 [--webtransport|--no-webtransport]" >&2; exit 2 ;;
  esac
done

WT_CMAKE_FLAG="OFF"
case "${BUILD_DED_WT^^}" in
  ON|1|TRUE|YES)
    WT_CMAKE_FLAG="ON"
    echo "[build_ded] Building Rust embedded WebTransport staticlib (libopenjk_wt.a)..."
    "${ROOT_DIR}/web/wt-sidecar-rs/build.sh" --staticlib
    ;;
  OFF|0|FALSE|NO)
    WT_CMAKE_FLAG="OFF"
    ;;
  *)
    echo "Invalid BUILD_DED_WT value: ${BUILD_DED_WT} (expected ON or OFF)" >&2
    exit 2
    ;;
esac

cmake -B "${BUILD_DIR}" -S "${ROOT_DIR}" -GNinja \
  -DCMAKE_BUILD_TYPE=Release \
  -DBuildMPEngine=OFF \
  -DBuildMPRdVanilla=OFF \
  -DBuildMPCGame=OFF \
  -DBuildMPUI=OFF \
  -DBuildMPDed=ON \
  -DBuildMPGame=ON \
  -DBuildMPRend2=OFF \
  -DBuildSPEngine=OFF \
  -DBuildSPGame=OFF \
  -DBuildSPRdVanilla=OFF \
  -DBuildDedWebTransport="${WT_CMAKE_FLAG}" \
  -DUseInternalPNG=ON \
  -DUseInternalZlib=ON \
  -DUseInternalJPEG=ON

ninja -C "${BUILD_DIR}"

mkdir -p "${BUILD_DIR}/base"
cp -f "${BUILD_DIR}/codemp/game/"*jampgame*.so "${BUILD_DIR}/base/" 2>/dev/null || true
echo "Built dedicated server (BuildDedWebTransport=${WT_CMAKE_FLAG}): ${BUILD_DIR}/openjkded.x86_64"
