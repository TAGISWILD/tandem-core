#!/usr/bin/env bash
# Phase 0/1 exit check against the local stack (or staging with EDGE/GIT_EDGE set).
# Covers every ingress route plus the genesis .gitattributes rule.
set -euo pipefail

cd "$(dirname "$0")/.."
# shellcheck disable=SC1091
[ -f .env ] && set -a && . ./.env && set +a
: "${TANDEM_BOOTSTRAP_TOKEN:?set TANDEM_BOOTSTRAP_TOKEN in .env}"

EDGE="${EDGE:-http://localhost:${TANDEM_EDGE_PORT:-8787}}"
GIT_EDGE="${GIT_EDGE:-http://git.localhost:${TANDEM_EDGE_PORT:-8787}}"
LOCAL="${LOCAL:-1}"
REPO="${REPO:-smoke/run-$(date +%s)}"
AUTH_BASIC="Authorization: Basic $(printf 'agent:%s' "$TANDEM_BOOTSTRAP_TOKEN" | base64 | tr -d '\n')"

pass() { printf '  \033[32mok\033[0m   %s\n' "$1"; }
fail() { printf '  \033[31mFAIL\033[0m %s\n' "$1"; exit 1; }
expect_status() { # name expected curl-args...
  local name=$1 want=$2; shift 2
  local got; got=$(curl -s -o /dev/null -w '%{http_code}' "$@")
  [ "$got" = "$want" ] && pass "$name ($got)" || fail "$name: expected $want, got $got"
}

echo "edge: $EDGE   git host: $GIT_EDGE"

expect_status "edge /healthz"           200 "$EDGE/healthz"
expect_status "web /"                   200 "$EDGE/"
expect_status "git host serves no web"  404 "$GIT_EDGE/"

# WebSocket upgrade through the edge (HTTP/1.1 101).
ws=$(curl -s -o /dev/null -w '%{http_code}' --http1.1 --max-time 3 \
  -H "Authorization: Bearer $TANDEM_BOOTSTRAP_TOKEN" \
  -H 'Connection: Upgrade' -H 'Upgrade: websocket' \
  -H 'Sec-WebSocket-Version: 13' -H 'Sec-WebSocket-Key: dGFuZGVtLXNtb2tlLWtleQ==' \
  "$EDGE/api/events" || true)
[ "$ws" = "101" ] && pass "/api/events upgrade (101)" || fail "/api/events upgrade: got $ws"

# MCP initialize handshake.
expect_status "/mcp/ rejects no token"  401 -X POST "$EDGE/mcp/"
init=$(curl -s -X POST "$EDGE/mcp/" \
  -H "Authorization: Bearer $TANDEM_BOOTSTRAP_TOKEN" \
  -H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"smoke","version":"0"}}}')
grep -q '"serverInfo"' <<<"$init" && pass "/mcp/ initialize" || fail "/mcp/ initialize: $init"

# Git Smart HTTP, both hosts.
expect_status "/git/ rejects no token"  401 "$EDGE/git/$REPO.git/info/refs?service=git-upload-pack"
if [ "$LOCAL" = 1 ]; then
  docker compose exec -T -u tandem git-http git-http init-repo "$REPO" >/dev/null
else
  echo "  (LOCAL=0: expecting $REPO to exist already)"
fi

work=$(mktemp -d); trap 'rm -rf "$work"' EXIT
g() { git -c "http.extraHeader=$AUTH_BASIC" -c user.name=smoke -c user.email=smoke@tandem.invalid "$@"; }

g clone -q "$EDGE/git/$REPO.git" "$work/a" 2>/dev/null && pass "clone via main host" || fail "clone via main host"
(
  cd "$work/a"
  echo "no attributes" > README
  g add README && g commit -qm "missing .gitattributes"
  if g push -q origin HEAD:main 2>/dev/null; then exit 1; fi
) && pass "push without .gitattributes rejected" || fail "push without .gitattributes was accepted"

(
  cd "$work/a"
  printf '* text=auto eol=lf\n' > .gitattributes
  g add .gitattributes && g commit -qm "genesis"
  g push -q "$GIT_EDGE/git/$REPO.git" HEAD:main
) && pass "push genesis via git host" || fail "push genesis via git host"

g clone -q "$EDGE/git/$REPO.git" "$work/b" && [ -f "$work/b/.gitattributes" ] \
  && pass "round-trip clone sees genesis commit" || fail "round-trip clone"

echo "all checks passed"
