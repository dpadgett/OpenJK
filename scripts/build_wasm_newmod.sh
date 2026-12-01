#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
BUILD_DIR="${BUILD_DIR:-${ROOT_DIR}/build-wasm-newmod}"
NEWMOD_RECOMP_DIR="${NEWMOD_RECOMP_DIR:-/home/dan/OpenJK/newmod-recomp}"
BUILD_WASM_NEWMOD="${BUILD_WASM_NEWMOD:-ON}"

source /home/dan/emsdk/emsdk_env.sh >/dev/null 2>&1

"${ROOT_DIR}/scripts/apply_emscripten_patches.sh"

emcmake cmake -B "${BUILD_DIR}" -S "${ROOT_DIR}" -GNinja \
  -DCMAKE_BUILD_TYPE=Release \
  -DBuildWasmNewMod="${BUILD_WASM_NEWMOD}" \
  -DNEWMOD_RECOMP_DIR="${NEWMOD_RECOMP_DIR}" \
  -DBuildMPEngine=ON \
  -DBuildMPRdVanilla=ON \
  -DBuildMPRdVulkan=OFF \
  -DBuildMPRend2=OFF \
  -DBuildDiscordRichPresence=OFF \
  -DBuildMPCGame=ON \
  -DBuildMPUI=ON \
  -DBuildMPDed=OFF \
  -DBuildMPGame=OFF \
  -DBuildSPEngine=OFF \
  -DBuildSPGame=OFF \
  -DBuildSPRdVanilla=OFF \
  -DUseInternalPNG=ON \
  -DUseInternalZlib=ON \
  -DUseInternalJPEG=ON

ninja -C "${BUILD_DIR}"

mkdir -p "${BUILD_DIR}/codemp"
if [[ "${BUILD_WASM_NEWMOD}" == "ON" ]]; then
  cp -f "${BUILD_DIR}/openjk-newmod.js" "${BUILD_DIR}/codemp/openjk-newmod.js"
  cp -f "${BUILD_DIR}/openjk-newmod.wasm" "${BUILD_DIR}/codemp/openjk-newmod.wasm"
else
  cp -f "${BUILD_DIR}/openjk.js" "${BUILD_DIR}/codemp/openjk.js"
  cp -f "${BUILD_DIR}/openjk.wasm" "${BUILD_DIR}/codemp/openjk.wasm"
fi
