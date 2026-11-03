#!/usr/bin/env bash
# One-shot root steps for Tandem staging on storm. Run once, yourself:
#   sudo bash ~/tandem/scripts/storm/root-setup.sh
#
#  1. lets `chauhan` use Docker (the docker group is root-equivalent on storm)
#  2. routes tandem-staging.ethiccode.in and tandem-git-staging.ethiccode.in
#     through the existing Cloudflare Tunnel to the Tandem edge on :8787,
#     repointing tandem-staging away from Fly. tunnel-routes.py validates
#     first, backs up, and rolls back if any existing hostname breaks.
# Safe to re-run: both steps are skipped if already done.
set -euo pipefail
[ "$(id -u)" = 0 ] || { echo "run with sudo: sudo bash $0" >&2; exit 1; }
cd "$(dirname "$0")"

echo "1/2 docker group"
if id -nG chauhan | tr ' ' '\n' | grep -qx docker; then
  echo "  chauhan is already in the docker group"
else
  usermod -aG docker chauhan
  echo "  added chauhan to docker (takes effect on the next login / ssh session)"
fi

echo "2/2 tunnel routes"
python3 ./tunnel-routes.py \
  --route tandem-staging=8787 \
  --route tandem-git-staging=8787 \
  --overwrite-dns tandem-staging

echo "done. Tell Claude it ran; the rest needs no sudo."
