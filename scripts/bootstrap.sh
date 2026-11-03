#!/usr/bin/env bash
# Self-tracking genesis for the local stack (PLAN.md §7):
#   pnpm tandem:bootstrap [--owner-name "Your Name"] [--no-push]
#
#  1. `orchestrator genesis`: the `tandem` workspace, the owner, claude and
#     antigravity principals, the tandem-core repo row, agent/owner tokens,
#     and the system.genesis event (hash-chain root). Secrets go to
#     .env.genesis (git-ignored, mode 600).
#  2. Creates tandem-core.git on the git-http volume, with the shared policy
#     hooks and tandem-merge as its merge driver.
#  3. Pushes this checkout's HEAD to tandem-core main as the owner, so Tandem
#     tracks its own history from here on.
# Safe to re-run: every step is skipped if already done.
set -euo pipefail

cd "$(dirname "$0")/.."
OWNER_NAME="$(git config user.name || echo owner)"
PUSH=1
while [ $# -gt 0 ]; do
  case "$1" in
    --owner-name) OWNER_NAME=$2; shift 2 ;;
    --no-push) PUSH=0; shift ;;
    *) echo "unknown argument: $1" >&2; exit 2 ;;
  esac
done

# shellcheck disable=SC1091
set -a && . ./.env && set +a
GENESIS_ENV=.env.genesis
EDGE_GIT="http://git.localhost:${TANDEM_EDGE_PORT:-8787}"

echo "1/3 genesis"
if [ -s "$GENESIS_ENV" ]; then
  echo "  $GENESIS_ENV exists; checking the database"
fi
tmp=$(mktemp); trap 'rm -f "$tmp"' EXIT
docker compose run --rm -T --no-deps \
  -e TANDEM_ADMIN_DATABASE_URL="postgres://tandem:${POSTGRES_PASSWORD}@postgres:5432/tandem?sslmode=disable" \
  orchestrator genesis --owner-name "$OWNER_NAME" > "$tmp"
if [ -s "$tmp" ]; then
  (umask 077 && cp "$tmp" "$GENESIS_ENV")
  echo "  secrets written to $GENESIS_ENV (mode 600, git-ignored)"
fi
[ -s "$GENESIS_ENV" ] || { echo "  database is bootstrapped but $GENESIS_ENV is missing; tokens can't be recovered (re-issue them)" >&2; exit 1; }
# shellcheck disable=SC1090
set -a && . "./$GENESIS_ENV" && set +a

echo "2/3 tandem-core.git"
if docker compose exec -T -u tandem git-http test -d /data/repos/tandem/tandem-core.git; then
  echo "  already exists"
else
  docker compose exec -T git-http entrypoint init-repo tandem/tandem-core | sed 's/^/  /'
fi
driver=$(docker compose exec -T -u tandem git-http git -C /data/repos/tandem/tandem-core.git config --get merge.tandem.driver)
echo "  merge.tandem.driver = $driver"

echo "3/3 seed history"
if [ "$PUSH" = 0 ]; then
  echo "  skipped (--no-push)"
else
  auth="Authorization: Basic $(printf 'owner:%s' "$TANDEM_OWNER_TOKEN" | base64 | tr -d '\n')"
  remote="$EDGE_GIT/git/tandem/tandem-core.git"
  if git -c credential.helper= -c "http.extraHeader=$auth" push -q "$remote" HEAD:refs/heads/main 2>/dev/null; then
    echo "  pushed $(git rev-parse --short HEAD) to tandem-core main"
  else
    echo "  not pushed: tandem-core main has history this checkout doesn't (never force-pushed)."
    echo "  fetch it first: git fetch $remote main"
  fi
fi

echo
echo "Tandem now tracks itself. Next:"
echo "  - claim the owner identity with a passkey: http://localhost:${TANDEM_EDGE_PORT:-8787}/register?invite=\$TANDEM_OWNER_INVITE (from $GENESIS_ENV)"
echo "  - agents use TANDEM_CLAUDE_TOKEN / TANDEM_ANTIGRAVITY_TOKEN and push to refs/tandem/agents/<their id>/*"
echo "  - hash-chain root: $TANDEM_GENESIS_ROOT"
