#!/usr/bin/env bash
# Runs dbmate (plain-SQL migrations in db/migrations) from its container, so no
# local install is needed. Use the *direct* (non-pooled) Neon endpoint:
# migrations need session-level features that transaction pooling breaks.
#   DATABASE_URL=postgres://... scripts/dbmate.sh up
#   DOCKER_NETWORK=tandem_default DATABASE_URL=postgres://tandem:...@postgres:5432/tandem?sslmode=disable scripts/dbmate.sh up
set -euo pipefail

cd "$(dirname "$0")/.."
: "${DATABASE_URL:?set DATABASE_URL (Neon: the direct endpoint)}"

exec docker run --rm \
  ${DOCKER_NETWORK:+--network "$DOCKER_NETWORK"} \
  -v "$PWD/db:/db" \
  -e DATABASE_URL \
  ghcr.io/amacneil/dbmate:2.29.3 \
  --migrations-dir /db/migrations --no-dump-schema --wait "$@"
