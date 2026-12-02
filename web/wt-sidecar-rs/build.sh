#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
IMAGE="${RUST_BUILDER_IMAGE:-rust:1-slim-bookworm}"
CACHE_VOL="${CARGO_CACHE_VOLUME:-wt-sidecar-cargo-cache}"

run_tests=0
for arg in "$@"; do
  case "$arg" in
    --test) run_tests=1 ;;
    *) echo "Usage: $0 [--test]" >&2; exit 2 ;;
  esac
done

if command -v cargo >/dev/null 2>&1 && command -v rustc >/dev/null 2>&1; then
  cd "$SCRIPT_DIR"
  if [[ "$run_tests" -eq 1 ]]; then
    cargo test
  fi
  cargo build --release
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
      cargo build --release
    '
fi

cp -f "$SCRIPT_DIR/target/release/wt-sidecar-rs" "$SCRIPT_DIR/wt-sidecar-rs"
chmod +x "$SCRIPT_DIR/wt-sidecar-rs"
ls -lh "$SCRIPT_DIR/wt-sidecar-rs"
