#!/usr/bin/env bash
# Reviewed, explicit root installation; does not start a timer or change PostgreSQL.
set -euo pipefail
[[ $EUID -eq 0 ]] || { echo 'Run as root.' >&2; exit 1; }
cd "$(dirname "$0")/../.."
for path in /etc/tandem-backup /var/lib/tandem-backups /usr/local/sbin/tandem-snapshot.py /usr/local/sbin/tandem-restore-smoke.py; do
    [[ ! -L "$path" ]] || { echo "Refusing symlink: $path" >&2; exit 1; }
done
install -d -m 0700 -o root -g root /etc/tandem-backup /var/lib/tandem-backups
if [[ ! -e /etc/tandem-backup/config.json ]]; then
    install -m 0600 -o root -g root scripts/backup/config.example.json /etc/tandem-backup/config.json
fi
install -m 0755 -o root -g root scripts/backup/tandem-snapshot.py scripts/backup/tandem-restore-smoke.py /usr/local/sbin/
install -m 0644 -o root -g root infra/systemd/tandem-backup.service infra/systemd/tandem-backup.timer /etc/systemd/system/
systemctl daemon-reload
printf '%s\n' 'Installed, timer not enabled. Review config; run a snapshot and isolated restore before enabling.'
