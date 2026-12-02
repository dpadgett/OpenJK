# Multi-stage Dockerfile for building and running OpenJK Rust WebTransport Sidecar
FROM rust:1-slim-bookworm AS builder

WORKDIR /src
COPY Cargo.toml Cargo.lock* ./
COPY src ./src
RUN cargo build --release

FROM debian:trixie-slim

RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates \
    && rm -rf /var/lib/apt/lists/*

COPY --from=builder /src/target/release/wt-sidecar-rs /usr/local/bin/wt-sidecar-rs
ENTRYPOINT ["/usr/local/bin/wt-sidecar-rs"]
