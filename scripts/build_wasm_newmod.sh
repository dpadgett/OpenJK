#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
BUILD_DIR="${ROOT_DIR}/build-wasm-newmod"
WEB_DIR="${ROOT_DIR}/web"
NEWMOD_RECOMP_DIR="${NEWMOD_RECOMP_DIR:-/home/dan/OpenJK/newmod-recomp}"

source /home/dan/emsdk/emsdk_env.sh >/dev/null 2>&1

"${ROOT_DIR}/scripts/apply_emscripten_patches.sh"

emcmake cmake -B "${BUILD_DIR}" -S "${ROOT_DIR}" -GNinja \
  -DCMAKE_BUILD_TYPE=Release \
  -DBuildWasmNewMod=ON \
  -DNEWMOD_RECOMP_DIR="${NEWMOD_RECOMP_DIR}" \
  -DBuildMPEngine=ON \
  -DBuildMPRdVanilla=ON \
  -DBuildMPCGame=ON \
  -DBuildMPUI=ON \
  -DBuildMPDed=OFF \
  -DBuildMPGame=OFF \
  -DBuildMPRend2=OFF \
  -DBuildSPEngine=OFF \
  -DBuildSPGame=OFF \
  -DBuildSPRdVanilla=OFF \
  -DUseInternalPNG=ON \
  -DUseInternalZlib=ON \
  -DUseInternalJPEG=ON

ninja -C "${BUILD_DIR}"

mkdir -p "${BUILD_DIR}/codemp" "${WEB_DIR}"
cp -f "${BUILD_DIR}/openjk-newmod.js" "${BUILD_DIR}/codemp/openjk-newmod.js"
cp -f "${BUILD_DIR}/openjk-newmod.wasm" "${BUILD_DIR}/codemp/openjk-newmod.wasm"
cp -f "${BUILD_DIR}/openjk-newmod.js" "${WEB_DIR}/openjk-newmod.js"
cp -f "${BUILD_DIR}/openjk-newmod.wasm" "${WEB_DIR}/openjk-newmod.wasm"
