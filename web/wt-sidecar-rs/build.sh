#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
IMAGE="${RUST_BUILDER_IMAGE:-rust:1-slim-bookworm}"
CACHE_VOL="${CARGO_CACHE_VOLUME:-wt-sidecar-cargo-cache}"

run_tests=0
build_bin=0
build_staticlib=0
for arg in "$@"; do
  case "$arg" in
    --test) run_tests=1 ;;
    --bin) build_bin=1 ;;
    --staticlib) build_staticlib=1 ;;
    *) echo "Usage: $0 [--test] [--bin] [--staticlib]" >&2; exit 2 ;;
  esac
done

# Default: build both the standalone wt-sidecar-rs binary and libopenjk_wt.a
if [[ "$build_bin" -eq 0 && "$build_staticlib" -eq 0 ]]; then
  build_bin=1
  build_staticlib=1
fi

run_cargo() {
  if [[ "$run_tests" -eq 1 ]]; then
    cargo test
  fi
  if [[ "$build_bin" -eq 1 && "$build_staticlib" -eq 1 ]]; then
    cargo build --release
  elif [[ "$build_staticlib" -eq 1 ]]; then
    cargo build --release --lib
  else
    cargo build --release --bin wt-sidecar-rs
  fi
}

if command -v cargo >/dev/null 2>&1 && command -v rustc >/dev/null 2>&1; then
  cd "$SCRIPT_DIR"
  run_cargo
else
  docker run --rm \
    -u "$(id -u):$(id -g)" \
    -e HOME=/tmp \
    -e CARGO_HOME=/cargo \
    -v "$CACHE_VOL:/cargo" \
    -v "$SCRIPT_DIR:/src" \
    -w /src \
    "$IMAGE" \
    bash -c '
      set -euo pipefail
      if [[ "'"$run_tests"'" -eq 1 ]]; then
        cargo test
      fi
      if [[ "'"$build_bin"'" -eq 1 && "'"$build_staticlib"'" -eq 1 ]]; then
        cargo build --release
      elif [[ "'"$build_staticlib"'" -eq 1 ]]; then
        cargo build --release --lib
      else
        cargo build --release --bin wt-sidecar-rs
      fi
    '
fi

if [[ "$build_bin" -eq 1 ]]; then
  cp -f "$SCRIPT_DIR/target/release/wt-sidecar-rs" "$SCRIPT_DIR/wt-sidecar-rs.tmp.$$"
  chmod +x "$SCRIPT_DIR/wt-sidecar-rs.tmp.$$"
  mv -f "$SCRIPT_DIR/wt-sidecar-rs.tmp.$$" "$SCRIPT_DIR/wt-sidecar-rs"
  ls -lh "$SCRIPT_DIR/wt-sidecar-rs"
fi

if [[ "$build_staticlib" -eq 1 ]]; then
  cp -f "$SCRIPT_DIR/target/release/libopenjk_wt.a" "$SCRIPT_DIR/libopenjk_wt.a.tmp.$$"
  mv -f "$SCRIPT_DIR/libopenjk_wt.a.tmp.$$" "$SCRIPT_DIR/libopenjk_wt.a"
  ls -lh "$SCRIPT_DIR/libopenjk_wt.a"
fi
