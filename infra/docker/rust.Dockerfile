# syntax=docker/dockerfile:1.7
# Builds Rust services; pick one with `--target git-http|orchestrator`.
# Build context: repository root.

# The two build stages share Cargo caches; `sharing=locked` serialises them so
# parallel BuildKit stages don't race on one target dir ("File exists", os error 17).
FROM rust:1.97-slim-bookworm AS build-git
WORKDIR /src
COPY Cargo.toml Cargo.lock ./
COPY crates crates
COPY services services
RUN --mount=type=cache,target=/usr/local/cargo/registry,sharing=locked \
    --mount=type=cache,target=/src/target,sharing=locked \
    cargo build --release --locked -p git-http -p merge-engine \
 && mkdir -p /out \
 && cp target/release/git-http target/release/tandem-merge /out/

FROM rust:1.97-slim-bookworm AS build-orchestrator
WORKDIR /src
COPY Cargo.toml Cargo.lock ./
COPY crates crates
COPY services services
RUN --mount=type=cache,target=/usr/local/cargo/registry,sharing=locked \
    --mount=type=cache,target=/src/target,sharing=locked \
    cargo build --release --locked -p orchestrator -p merge-engine \
 && mkdir -p /out \
 && cp target/release/orchestrator target/release/tandem-merge /out/

FROM debian:bookworm-slim AS runtime
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates tini \
 && rm -rf /var/lib/apt/lists/* \
 && useradd --system --uid 10001 --create-home tandem

FROM runtime AS git-http
RUN apt-get update \
 && apt-get install -y --no-install-recommends git \
 && rm -rf /var/lib/apt/lists/* \
 && mkdir -p /data/repos \
 && chown tandem:tandem /data/repos
COPY --from=build-git /out/git-http /out/tandem-merge /usr/local/bin/
# Shared hooks: every repo points core.hooksPath here, so policy ships with the image.
COPY services/git-http/hooks/ /usr/local/share/tandem/hooks/
COPY infra/docker/git-http-entrypoint.sh /usr/local/bin/entrypoint
ENV TANDEM_REPO_ROOT=/data/repos
VOLUME /data/repos
EXPOSE 8081
# Starts as root only to fix volume ownership, then drops to `tandem`.
ENTRYPOINT ["/usr/bin/tini", "--", "entrypoint"]

FROM runtime AS orchestrator
# git for the merge queue; the Docker CLI drives the local verification
# sandbox (production uses the Firecracker tier instead, PLAN.md §4.5).
RUN apt-get update \
 && apt-get install -y --no-install-recommends git \
 && rm -rf /var/lib/apt/lists/*
COPY --from=docker:29.1.5-cli /usr/local/bin/docker /usr/local/bin/docker
COPY --from=build-orchestrator /out/orchestrator /out/tandem-merge /usr/local/bin/
USER tandem
EXPOSE 8070
ENTRYPOINT ["/usr/bin/tini", "--", "orchestrator"]
