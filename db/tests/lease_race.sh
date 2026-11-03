#!/usr/bin/env bash
# Concurrency check (PLAN.md Phase 2 exit): N principals race for the same
# exclusive lease in parallel; exactly one may win. Runs inside the test
# database container via psql. Expects db/tests/phase2.sql fixtures (ws alpha,
# repo core) to exist.
set -euo pipefail

PSQL=(docker exec -i "${PG_CONTAINER:?}" psql -U "${PG_USER:?}" -d "${PG_DB:?}" -qtAX -v ON_ERROR_STOP=1)
N="${N:-200}"
KEY="ts:src/race.ts#function:hot_$(date +%s%N)"

ws=$("${PSQL[@]}" -c "SELECT id FROM workspace WHERE slug = 'alpha'")
repo=$("${PSQL[@]}" -c "SELECT id FROM repo WHERE name = 'core'")
"${PSQL[@]}" -c "INSERT INTO principal (kind, display_name) SELECT 'agent', 'racer-' || g FROM generate_series(1, $N) g;
                 INSERT INTO membership SELECT '$ws', id, 'agent' FROM principal WHERE display_name LIKE 'racer-%' ON CONFLICT DO NOTHING;" >/dev/null
racers=$("${PSQL[@]}" -c "SELECT id FROM principal WHERE display_name LIKE 'racer-%' ORDER BY display_name LIMIT $N")

claim() {
  "${PSQL[@]}" <<SQL
SET ROLE app_user;
SELECT set_config('tandem.workspace_id', '$ws', false), set_config('tandem.principal_id', '$1', false) \\g /dev/null
SELECT granted FROM tandem_claim_entity('$repo', ARRAY['$KEY'], 'exclusive', 300, '0123456789abcdef0123456789abcdef01234567');
SQL
}
export -f claim; export KEY ws repo; export PSQL_STR="${PSQL[*]}"

results=$(printf '%s\n' $racers | xargs -P 50 -I{} bash -c 'PSQL=($PSQL_STR); claim "$@"' _ {})
wins=$(grep -c '^t$' <<<"$results" || true)
losses=$(grep -c '^f$' <<<"$results" || true)
echo "lease race: $N claimants, $wins granted, $losses denied"
[ "$wins" = 1 ] && [ $((wins + losses)) = "$N" ] || { echo "FAILED: expected exactly 1 grant out of $N"; exit 1; }
