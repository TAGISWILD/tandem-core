#!/usr/bin/env bash
# End-to-end merge queue scenarios (Phase 7) against the local stack, using the
# genesis agents (claude, antigravity) in the `tandem` workspace.
# Needs `pnpm tandem:bootstrap` to have run (.env.genesis).
#
#  A  two agents append different functions to the same file from the same
#     base: the 2nd needs the AST merge (a line merge conflicts) -> both merged
#  B  rogue CSS in TSX -> rejected_compliance + compliance.violation events
#     naming the agent; main unchanged
#  C  a type error -> rejected_verify, with tsc's output in verification.failed
#  D  both agents change the same function -> merge.conflict with the entity key
set -euo pipefail

cd "$(dirname "$0")/.."
ROOT="$(pwd)"
set -a && . ./.env && . ./.env.genesis && set +a
EDGE_GIT="http://git.localhost:${TANDEM_EDGE_PORT:-8787}"
REPO_NAME="queue-demo-$(date +%s)"
URL="$EDGE_GIT/git/tandem/$REPO_NAME.git"

pass() { printf '  \033[32mok\033[0m   %s\n' "$1"; }
fail() { printf '  \033[31mFAIL\033[0m %s\n' "$1"; exit 1; }
sql() { docker compose -f "$ROOT/docker-compose.yml" exec -T postgres psql -U tandem -d tandem -qtAX -v ON_ERROR_STOP=1 "$@"; }
auth() { printf 'Authorization: Basic %s' "$(printf 'x:%s' "$1" | base64 | tr -d '\n')"; }
G() { local tok=$1; shift; git -c credential.helper= -c "http.extraHeader=$(auth "$tok")" \
  -c user.name=agent -c user.email=agent@tandem.invalid "$@"; }

# Waits for the merge request of <sha> to leave queued/running; prints its status.
wait_for() {
  local sha=$1 status=""
  for _ in $(seq 120); do
    status=$(sql -c "SELECT status FROM merge_request WHERE sha = '$sha' ORDER BY id DESC LIMIT 1")
    case "$status" in queued|running|"") sleep 1 ;; *) echo "$status"; return ;; esac
  done
  echo "timeout:$status"
}
main_sha() { G "$TANDEM_OWNER_TOKEN" ls-remote "$URL" refs/heads/main | cut -f1; }
events() { sql -c "SELECT type FROM event WHERE payload->>'sha' = '$1' ORDER BY seq" | tr '\n' ' '; }

echo "repo tandem/$REPO_NAME"
REPO_ID=$(sql -c "INSERT INTO repo (workspace_id, name) VALUES ('$TANDEM_GENESIS_WORKSPACE_ID', '$REPO_NAME') RETURNING id" | head -1)
docker compose -f "$ROOT/docker-compose.yml" exec -T git-http entrypoint init-repo "tandem/$REPO_NAME" >/dev/null

work=$(mktemp -d); trap 'rm -rf "$work"' EXIT
git init -q -b main "$work/seed" && cd "$work/seed"
printf '* text=auto eol=lf\n*.ts merge=tandem\n*.tsx merge=tandem\n' > .gitattributes
printf '{ "compilerOptions": { "strict": true, "noEmit": true, "target": "ES2022", "module": "ESNext", "jsx": "react-jsx", "skipLibCheck": true }, "include": ["src"] }\n' > tsconfig.json
mkdir -p src .tandem
printf 'export function one(): number {\n  return 1;\n}\n' > src/math.ts
printf '#!/bin/sh\nset -e\ntsc --noEmit -p .\necho "typecheck ok"\n' > .tandem/verify.sh
G x add -A && G x commit -qm "seed" && G "$TANDEM_OWNER_TOKEN" push -q "$URL" HEAD:main
BASE=$(git rev-parse HEAD)
pass "seeded main ($(git rev-parse --short HEAD))"

# Branch from the seed as <agent>, apply <script>, push to the agent's staging ref; echoes the sha.
candidate() { # token agent_id task message shell...
  local tok=$1 id=$2 task=$3 msg=$4; shift 4
  git checkout -q --detach "$BASE"
  sh -c "$*"
  G x add -A && G x commit -qm "$msg"
  G "$tok" push -q "$URL" "HEAD:refs/tandem/agents/$id/$task" 2>/dev/null
  git rev-parse HEAD
}

echo "A: disjoint additions, AST merge"
A1=$(candidate "$TANDEM_CLAUDE_TOKEN" "$TANDEM_CLAUDE_ID" a "claude: add two" \
  "printf '\nexport function two(): number {\n  return 2;\n}\n' >> src/math.ts")
[ "$(wait_for "$A1")" = merged ] && pass "claude's candidate merged (fast-forward)" || fail "A1: $(wait_for "$A1")"
A2=$(candidate "$TANDEM_ANTIGRAVITY_TOKEN" "$TANDEM_ANTIGRAVITY_ID" a "antigravity: add three" \
  "printf '\nexport function three(): number {\n  return 3;\n}\n' >> src/math.ts")
[ "$(wait_for "$A2")" = merged ] && pass "antigravity's candidate merged" || fail "A2: $(wait_for "$A2"): $(sql -c "SELECT result FROM merge_request WHERE sha='$A2'")"
G "$TANDEM_OWNER_TOKEN" fetch -q "$URL" main && content=$(git show FETCH_HEAD:src/math.ts)
for f in one two three; do grep -q "function $f" <<<"$content" || fail "main lacks $f()"; done
pass "main has one(), two() and three() via the tandem-merge driver"
git merge-tree --write-tree "$A1" "$A2" >/dev/null 2>&1 && fail "fixture: stock git should conflict" \
  || pass "stock git would have conflicted on the same pair"
[ "$(git log -1 --format=%an FETCH_HEAD)" = "Tandem merge queue" ] && pass "merge commit authored by the queue"
grep -q "verification.passed" <<<"$(events "$A2")" && pass "merged tree passed the sandbox (verification.passed)"
MAIN_AFTER_A=$(main_sha)

echo "B: compliance gate"
B=$(candidate "$TANDEM_CLAUDE_TOKEN" "$TANDEM_CLAUDE_ID" b "claude: rogue badge" \
  "printf 'export const Rogue = () => <span style={{ color: \"#ff0000\" }} className=\"p-[13px]\">!</span>;\n' > src/rogue.tsx")
[ "$(wait_for "$B")" = rejected_compliance ] && pass "rejected_compliance" || fail "B: $(wait_for "$B")"
n=$(sql -c "SELECT count(*) FROM event WHERE type = 'compliance.violation' AND payload->>'sha' = '$B' AND payload->>'principal_id' = '$TANDEM_CLAUDE_ID'")
[ "$n" -ge 3 ] && pass "$n compliance.violation events addressed to claude" || fail "B: only $n violation events"
sql -c "SELECT '    ' || (payload->'violation'->>'rule') || ' @ ' || (payload->'violation'->>'file') || ':' || (payload->'violation'->>'line') FROM event WHERE type = 'compliance.violation' AND payload->>'sha' = '$B' ORDER BY seq"
[ "$(main_sha)" = "$MAIN_AFTER_A" ] && pass "main unchanged" || fail "main moved after a rejection"
grep -q "verification.started" <<<"$(events "$B")" && fail "verification ran after a compliance failure" || pass "no sandbox run after a compliance failure"

echo "C: verification sandbox"
C=$(candidate "$TANDEM_ANTIGRAVITY_TOKEN" "$TANDEM_ANTIGRAVITY_ID" c "antigravity: type error" \
  "printf 'export const broken: number = \"nope\";\n' > src/broken.ts")
[ "$(wait_for "$C")" = rejected_verify ] && pass "rejected_verify" || fail "C: $(wait_for "$C")"
out=$(sql -c "SELECT payload->'verdict'->>'output_tail' FROM event WHERE type = 'verification.failed' AND payload->>'sha' = '$C'")
grep -q "TS2322" <<<"$out" && pass "verification.failed carries tsc's TS2322 error" || fail "C: output was: $out"
[ "$(main_sha)" = "$MAIN_AFTER_A" ] && pass "main unchanged"

echo "D: true conflict"
D1=$(candidate "$TANDEM_CLAUDE_TOKEN" "$TANDEM_CLAUDE_ID" d "claude: one -> 10" "sed -i.bak 's/return 1;/return 10;/' src/math.ts && rm src/math.ts.bak")
[ "$(wait_for "$D1")" = merged ] && pass "first change to one() merged" || fail "D1: $(wait_for "$D1")"
D2=$(candidate "$TANDEM_ANTIGRAVITY_TOKEN" "$TANDEM_ANTIGRAVITY_ID" d "antigravity: one -> 100" "sed -i.bak 's/return 1;/return 100;/' src/math.ts && rm src/math.ts.bak")
[ "$(wait_for "$D2")" = conflict ] && pass "competing change to one() -> conflict" || fail "D2: $(wait_for "$D2")"
key=$(sql -c "SELECT payload->'result'->'conflicts'->0->>'entity_key' FROM event WHERE type = 'merge.conflict' AND payload->>'sha' = '$D2'")
[ "$key" = "ts:src/math.ts#function:one" ] && pass "merge.conflict names $key" || fail "D2 entity key: $key"

echo "merge queue e2e: all scenarios passed (repo id $REPO_ID)"
