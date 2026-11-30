#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
BUILD_DIR="${ROOT_DIR}/build-ded"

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
  -DUseInternalPNG=ON \
  -DUseInternalZlib=ON \
  -DUseInternalJPEG=ON

ninja -C "${BUILD_DIR}"

mkdir -p "${BUILD_DIR}/base"
cp -f "${BUILD_DIR}/codemp/game/"*jampgame*.so "${BUILD_DIR}/base/" 2>/dev/null || true
echo "Built dedicated server: ${BUILD_DIR}/openjkded.x86_64"
