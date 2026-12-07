#!/usr/bin/env bash
# Spins up a disposable Postgres 16, runs migrations up -> down -> up, then the
# data-plane assertions and the lease race. Leaves nothing behind.
set -euo pipefail

cd "$(dirname "$0")/.."
NET=tandem-dbtest-$$
PG=tandem-dbtest-pg-$$
export PG_CONTAINER=$PG PG_USER=owner PG_DB=tandem
cleanup() { docker rm -f "$PG" >/dev/null 2>&1 || true; docker network rm "$NET" >/dev/null 2>&1 || true; }
trap cleanup EXIT

docker network create "$NET" >/dev/null
docker run -d --name "$PG" --network "$NET" -e POSTGRES_USER=owner -e POSTGRES_PASSWORD=owner \
  -e POSTGRES_DB=tandem \
  -e TANDEM_WEB_DB_PASSWORD=test-web -e TANDEM_GIT_DB_PASSWORD=test-git \
  -e TANDEM_MCP_DB_PASSWORD=test-mcp -e TANDEM_ORCH_DB_PASSWORD=test-orch \
  -e TANDEM_RELAY_DB_PASSWORD=test-relay \
  -v "$PWD/db/dev-init:/docker-entrypoint-initdb.d:ro" \
  postgres:16-alpine >/dev/null

export DOCKER_NETWORK=$NET DATABASE_URL="postgres://owner:owner@$PG:5432/tandem?sslmode=disable"
scripts/dbmate.sh up >/dev/null
n=$(ls db/migrations/*.sql | wc -l)
for _ in $(seq "$n"); do scripts/dbmate.sh rollback >/dev/null; done
scripts/dbmate.sh up >/dev/null
echo "migrations: up/down/up ok ($n files)"

# One session, so genesis.sql can reuse phase2.sql's helpers and roles.
{
  cat db/tests/phase2.sql db/tests/genesis.sql db/tests/merge_queue.sql db/tests/upstream.sql db/tests/github.sql db/tests/workspace_admin.sql db/tests/collab.sql db/tests/plan_runs.sql db/tests/mentions.sql db/tests/agent_owner.sql db/tests/parallax_publication.sql
  printf 'BEGIN ISOLATION LEVEL REPEATABLE READ;\n'
  cat db/tests/parallax_projection_fixtures.sql db/tests/parallax_projections.sql
  printf 'BEGIN;\n'
  cat db/tests/parallax_projection_fixtures.sql db/tests/parallax_operations.sql
} | docker exec -i "$PG" psql -U owner -d tandem -X -q 2>&1 \
  | sed 's/^psql:<stdin>:[0-9]*: //; s/^NOTICE:  /  /'
bash db/tests/lease_race.sh
