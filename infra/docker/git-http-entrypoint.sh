#!/bin/sh
# Fly volumes (and fresh Docker volumes on some hosts) mount root-owned. Fix the
# mount point once, then run git-http unprivileged.
set -eu

if [ "$(id -u)" = 0 ]; then
  chown tandem:tandem "$TANDEM_REPO_ROOT"
  exec setpriv --reuid=tandem --regid=tandem --init-groups git-http "$@"
fi
exec git-http "$@"
