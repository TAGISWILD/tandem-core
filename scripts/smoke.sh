#!/usr/bin/env bash
# Ingress + authorization smoke test against the local stack (PLAN.md Phase 0-2).
#
# LOCAL=1 (default): provisions throwaway workspaces, principals and tokens
# via psql in the postgres container, then checks every route, the
# per-principal token rules for git-http and mcp, and ref policy.
#
# LOCAL=0 (staging): set EDGE, GIT_EDGE, SMOKE_TOKEN (a git:read+git:write
# token) and REPO (<workspace>/<repo>, empty, registered and on disk).
set -euo pipefail

cd "$(dirname "$0")/.."
# shellcheck disable=SC1091
[ -f .env ] && set -a && . ./.env && set +a

EDGE="${EDGE:-http://localhost:${TANDEM_EDGE_PORT:-8787}}"
GIT_EDGE="${GIT_EDGE:-http://git.localhost:${TANDEM_EDGE_PORT:-8787}}"
LOCAL="${LOCAL:-1}"

pass() { printf '  \033[32mok\033[0m   %s\n' "$1"; }
fail() { printf '  \033[31mFAIL\033[0m %s\n' "$1"; exit 1; }
status_of() { curl -s -o /dev/null -w '%{http_code}' "$@"; }
expect_status() { # name expected curl-args...
  local name=$1 want=$2; shift 2
  local got; got=$(status_of "$@")
  [ "$got" = "$want" ] && pass "$name ($got)" || fail "$name: expected $want, got $got"
}
basic() { printf 'Authorization: Basic %s' "$(printf 'x:%s' "$1" | base64 | tr -d '\n')"; }
# git with a token, identity and no credential helpers.
g() { local tok=$1; shift; git -c credential.helper= -c "http.extraHeader=$(basic "$tok")" \
  -c user.name=smoke -c user.email=smoke@tandem.invalid "$@"; }

psql_owner() { docker compose exec -T postgres psql -U tandem -d tandem -qtAX -v ON_ERROR_STOP=1 "$@"; }

if [ "$LOCAL" = 1 ]; then
  RUN="s$(date +%s)"
  WS="smoke-$RUN"; OTHER_WS="other-$RUN"; REPO="$WS/core"
  T_HUMAN="tdm_pat_$(openssl rand -hex 32)"
  T_AGENT="tdm_agt_$(openssl rand -hex 32)"
  T_VIEWER="tdm_pat_$(openssl rand -hex 32)"
  T_OTHER="tdm_pat_$(openssl rand -hex 32)"
  T_WEB="tdm_web_$(openssl rand -hex 32)"
  T_REVOKED="tdm_pat_$(openssl rand -hex 32)"
  AGENT_ID=$(psql_owner -v ws="$WS" -v other_ws="$OTHER_WS" -v t_human="$T_HUMAN" -v t_agent="$T_AGENT" \
    -v t_viewer="$T_VIEWER" -v t_other="$T_OTHER" -v t_web="$T_WEB" -v t_revoked="$T_REVOKED" <<'SQL'
\o /dev/null
SELECT workspace_id AS ws_id, invite_code AS inv FROM tandem_bootstrap_workspace(:'ws', 'Smoke') \gset
SELECT principal_id AS human FROM tandem_invite_redeem(sha256(convert_to(:'inv', 'UTF8')), 'smoke-human') \gset
INSERT INTO principal (kind, display_name) VALUES ('agent', 'smoke-agent') RETURNING id AS agent \gset
INSERT INTO principal (kind, display_name) VALUES ('human', 'smoke-viewer') RETURNING id AS viewer \gset
INSERT INTO membership VALUES (:'ws_id', :'agent', 'agent'), (:'ws_id', :'viewer', 'viewer');
INSERT INTO repo (workspace_id, name) VALUES (:'ws_id', 'core');
SELECT tandem_issue_token(:'ws_id', :'human', 'pat', sha256(convert_to(:'t_human', 'UTF8')),
  '{git:read,git:write,mcp:lease}', :'human', interval '1 hour');
SELECT tandem_issue_token(:'ws_id', :'agent', 'agent', sha256(convert_to(:'t_agent', 'UTF8')),
  '{git:read,git:write,mcp:lease}', :'human', interval '1 hour');
SELECT tandem_issue_token(:'ws_id', :'viewer', 'pat', sha256(convert_to(:'t_viewer', 'UTF8')),
  '{git:read,git:write}', :'viewer', interval '1 hour');
SELECT tandem_issue_token(:'ws_id', :'human', 'web_session', sha256(convert_to(:'t_web', 'UTF8')),
  '{git:read,git:write}', :'human', interval '1 hour');
SELECT token_id AS revoked FROM tandem_issue_token(:'ws_id', :'human', 'pat', sha256(convert_to(:'t_revoked', 'UTF8')),
  '{git:read}', :'human', interval '1 hour') \gset
UPDATE api_token SET revoked_at = now() WHERE id = :'revoked';
SELECT workspace_id AS ws2, invite_code AS inv2 FROM tandem_bootstrap_workspace(:'other_ws', 'Other') \gset
SELECT principal_id AS other FROM tandem_invite_redeem(sha256(convert_to(:'inv2', 'UTF8')), 'other-human') \gset
SELECT tandem_issue_token(:'ws2', :'other', 'pat', sha256(convert_to(:'t_other', 'UTF8')),
  '{git:read,git:write}', :'other', interval '1 hour');
\o
\echo :agent
SQL
)
  docker compose exec -T git-http entrypoint init-repo "$REPO" >/dev/null
else
  : "${SMOKE_TOKEN:?LOCAL=0 needs SMOKE_TOKEN}" "${REPO:?LOCAL=0 needs REPO=<workspace>/<repo>}"
  T_HUMAN=$SMOKE_TOKEN
fi
GIT_URL="$EDGE/git/$REPO.git"
REFS="$GIT_URL/info/refs"

echo "edge: $EDGE   git host: $GIT_EDGE   repo: $REPO"

echo "routing"
expect_status "edge /healthz"           200 "$EDGE/healthz"
expect_status "web /"                   200 "$EDGE/"
expect_status "git host serves no web"  404 "$GIT_EDGE/"
ws=$(status_of --http1.1 --max-time 3 -H "Authorization: Bearer ${TANDEM_BOOTSTRAP_TOKEN:-}" \
  -H 'Connection: Upgrade' -H 'Upgrade: websocket' -H 'Sec-WebSocket-Version: 13' \
  -H 'Sec-WebSocket-Key: dGFuZGVtLXNtb2tlLWtleQ==' "$EDGE/api/events" || true)
[ "$ws" = "101" ] && pass "/api/events upgrade (101)" || fail "/api/events upgrade: got $ws"

echo "mcp"
mcp() { curl -s -X POST "$EDGE/mcp/" -H 'Content-Type: application/json' \
  -H 'Accept: application/json, text/event-stream' "$@"; }
INIT='{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"smoke","version":"0"}}}'
PING='{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"tandem_ping","arguments":{}}}'
expect_status "/mcp/ rejects no token"  401 -X POST "$EDGE/mcp/"
expect_status "/mcp/ rejects unknown token" 401 -X POST -H "Authorization: Bearer tdm_pat_nope" "$EDGE/mcp/"
grep -q '"serverInfo"' <<<"$(mcp -H "Authorization: Bearer $T_HUMAN" -d "$INIT")" && pass "/mcp/ initialize with user token" \
  || fail "/mcp/ initialize"
if [ "$LOCAL" = 1 ]; then
  expect_status "/mcp/ rejects revoked token" 401 -X POST -H "Authorization: Bearer $T_REVOKED" "$EDGE/mcp/"
  expect_status "/mcp/ rejects browser session token" 401 -X POST -H "Authorization: Bearer $T_WEB" "$EDGE/mcp/"
  ping=$(mcp -H "Authorization: Bearer $T_AGENT" -d "$PING")
  grep -q "principal_id.*$AGENT_ID" <<<"${ping//\\/}" && pass "tandem_ping sees the agent's identity" || fail "tandem_ping: $ping"
fi

echo "git-http"
expect_status "rejects no token"        401 "$REFS?service=git-upload-pack"
expect_status "rejects unknown token"   401 -H "$(basic tdm_pat_nope)" "$REFS?service=git-upload-pack"
expect_status "user token can fetch"    200 -H "$(basic "$T_HUMAN")" "$REFS?service=git-upload-pack"
if [ "$LOCAL" = 1 ]; then
  expect_status "rejects revoked token"   401 -H "$(basic "$T_REVOKED")" "$REFS?service=git-upload-pack"
  expect_status "rejects browser session token" 401 -H "$(basic "$T_WEB")" "$REFS?service=git-upload-pack"
  expect_status "other tenant sees 404 (RLS)" 404 -H "$(basic "$T_OTHER")" "$REFS?service=git-upload-pack"
  expect_status "viewer can fetch"        200 -H "$(basic "$T_VIEWER")" "$REFS?service=git-upload-pack"
  expect_status "viewer cannot push (scope)" 403 -H "$(basic "$T_VIEWER")" "$REFS?service=git-receive-pack"
fi

work=$(mktemp -d); trap 'rm -rf "$work"' EXIT
g "$T_HUMAN" clone -q "$GIT_URL" "$work/a" 2>/dev/null && pass "clone via main host" || fail "clone via main host"
(
  cd "$work/a"
  echo "no attributes" > README
  g "$T_HUMAN" add README && g "$T_HUMAN" commit -qm "missing .gitattributes"
  if g "$T_HUMAN" push -q origin HEAD:main 2>/dev/null; then exit 1; fi
) && pass "push without .gitattributes rejected" || fail "push without .gitattributes was accepted"
(
  cd "$work/a"
  printf '* text=auto eol=lf\n' > .gitattributes
  g "$T_HUMAN" add .gitattributes && g "$T_HUMAN" commit -qm "genesis"
  g "$T_HUMAN" push -q "$GIT_EDGE/git/$REPO.git" HEAD:main
) && pass "push genesis via git host" || fail "push genesis via git host"
g "$T_HUMAN" clone -q "$GIT_URL" "$work/b" && [ -f "$work/b/.gitattributes" ] \
  && pass "round-trip clone sees genesis commit" || fail "round-trip clone"

if [ "$LOCAL" = 1 ]; then
  (
    cd "$work/b"
    echo agent > AGENT && g "$T_AGENT" add AGENT && g "$T_AGENT" commit -qm "agent work"
    if g "$T_AGENT" push -q "$GIT_URL" HEAD:main 2>/dev/null; then exit 1; fi
  ) && pass "agent cannot push to main" || fail "agent pushed to main"
  (
    cd "$work/b"
    if g "$T_AGENT" push -q "$GIT_URL" "HEAD:refs/tandem/agents/00000000-0000-0000-0000-000000000000/x" 2>/dev/null; then exit 1; fi
  ) && pass "agent cannot push to another agent's refs" || fail "agent pushed to another agent's refs"
  (cd "$work/b" && g "$T_AGENT" push -q "$GIT_URL" "HEAD:refs/tandem/agents/$AGENT_ID/task-1") \
    && pass "agent can push to its own staging ref" || fail "agent push to own staging ref"
  (
    cd "$work/b"
    if g "$T_OTHER" push -q "$GIT_URL" HEAD:refs/heads/evil 2>/dev/null; then exit 1; fi
  ) && pass "other tenant cannot push" || fail "other tenant pushed"
fi

echo "all checks passed"
