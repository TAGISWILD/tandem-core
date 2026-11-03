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
# storm runs the Docker *snap*, which doesn't create a docker group and leaves
# the socket root:root. Create the group and hand the *current* socket to it
# rather than restarting dockerd: a restart would bounce every container on
# this shared box. dockerd uses `--group docker` by default, so the socket
# keeps this group across future restarts.
getent group docker >/dev/null || { groupadd --system docker && echo "  created group docker"; }
if id -nG chauhan | tr ' ' '\n' | grep -qx docker; then
  echo "  chauhan is already in the docker group"
else
  usermod -aG docker chauhan
  echo "  added chauhan to docker (takes effect on the next login / ssh session)"
fi
if [ -S /var/run/docker.sock ] && [ "$(stat -c %G /var/run/docker.sock)" != docker ]; then
  chgrp docker /var/run/docker.sock && chmod 660 /var/run/docker.sock
  echo "  /var/run/docker.sock is now root:docker (no dockerd restart)"
fi

echo "2/2 tunnel routes"
python3 ./tunnel-routes.py \
  --route tandem-staging=8787 \
  --route tandem-git-staging=8787 \
  --overwrite-dns tandem-staging

echo "done. Tell Claude it ran; the rest needs no sudo."
