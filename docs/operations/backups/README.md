# Tandem local logical backup baseline

This baseline takes a consistent logical snapshot of `tandem` every five minutes without restarting or changing PostgreSQL. It is a first recovery layer, **not WAL archiving, PITR, an off-host backup, or proof of the seven-day requirement**. Existing PostgreSQL settings stay unchanged. The database snapshot and role globals are separate captures; they are not a jointly atomic cluster backup.

An encrypted off-host copy and a fuller SQL+web restore were added on 2026-12-10
IST; see [the release evidence](../../parallax/HOSTING.md#receipt-recovery-release).
The off-host target is currently an operator Mac, with availability limitations.
The local snapshot baseline described here remains unchanged, and backup issue
#2 remains open for historical coverage, PITR and complete application recovery.

## Install and prove one snapshot

Use a reviewed checkout on `storm` and an operator account with sudo. `scripts/backup/install.sh` installs private directories, a fixed JSON config and systemd files, but deliberately does not enable a timer or start a service. Existing config is preserved. Before replacing an existing installation, copy its scripts, config and units into a root-only rollback directory.

```sh
sudo bash scripts/backup/install.sh
sudo /usr/local/sbin/tandem-snapshot.py
sudo find /var/lib/tandem-backups -mindepth 1 -maxdepth 1 -type d
# Replace the literal placeholder with the completed directory printed by snapshot.
sudo /usr/local/sbin/tandem-restore-smoke.py /var/lib/tandem-backups/COMPLETED_SNAPSHOT_DIRECTORY
```

The config defaults to the actual Compose identity `tandem` / `postgres`, container `tandem-postgres-1`, database/user `tandem`. Verify those facts before installation. Neither script discovers or prints connection strings. Docker uses existing in-container local database access. Do not grant Docker-group access to reviewers: that grants root-equivalent host control.

Snapshots are atomic directories containing `database.dump` (`pg_dump -Fc`), `globals.sql` (`pg_dumpall --globals-only`), metadata (including role names only, without role secrets) and a SHA-256 manifest. **Globals include role password hashes.** Keep directory mode 0700 and files 0600; do not attach artifacts to issues, check them into Git, or paste them into chat. A lock excludes overlapping runs; per-command timeouts bound stalled commands. Insufficient free space or wrong container labels fail before dumping. Disk admission reserves the configured minimum plus three times the current database size; this is a conservative admission check, not a disk quota or a guarantee against concurrent host disk consumption.

Interrupted commands publish no completed directory or success pointer. Root-only incomplete directories left by power loss are ignored by retention; inspect and remove them manually after confirming no backup process is running. Retention removes only recognized private directories older than eight days, never follows symlinks, skips unknown files, and preserves the newest completed snapshot even if stale. Snapshot cleanup runs only after success; if disk pressure prevents a new backup, inspect disk use rather than deleting the last recovery point.

## Enable scheduling only after the isolated drill passes

```sh
sudo systemctl enable --now tandem-backup.timer
sudo systemctl list-timers tandem-backup.timer --no-pager
sudo systemctl status tandem-backup.service --no-pager
sudo journalctl -u tandem-backup.service --since today --no-pager
```

The service does not require a specifically named Docker systemd unit, so it also works with snap-managed Docker. Its fixed PATH prefers `/snap/docker/current/bin/docker`, the installed official Docker client, when present; distro installations fall back to the ordinary system paths. This avoids executing the Snap launcher, which tries to create `/root/snap` and change confinement under the service sandbox. `NoNewPrivileges`, `PrivateTmp`, `ProtectHome` and `ProtectSystem=strict` remain enabled. The direct client was verified under that exact confinement on `storm`. Docker availability is checked by the snapshot command itself; an unavailable daemon fails the run without publishing a snapshot. The timer targets every five minutes with up to ten seconds jitter, one persistent catch-up run after downtime, and a 15-minute service deadline. This schedule alone does not establish an RPO: failures, dump duration and host downtime must be measured and alerted. No monitoring integration is installed by this baseline. Arrange an external alert for missing completed snapshots beyond the accepted freshness threshold and low disk space; verify it can wake an owner. Budget storage for at least 2,304 dumps over eight days, plus filesystem overhead, globals and reserve. Measure actual compressed dump size and free disk, rather than assuming database size equals archive size.

## Isolated restore drill

The smoke script verifies private ownership and SHA-256 hashes before launching Docker. It starts its own uniquely named PostgreSQL 16 container with no network, no published ports, a read-only root, bounded temporary storage (512 MiB data), 1 GiB RAM, one CPU and 256 PIDs. It imports the dump with `--no-owner --no-privileges`, reports database/table/sequence counts, and removes only the exact container whose drill ownership label matches. It never reads live data or targets an existing container. The globals artifact is intentionally not applied in this smoke test. Missing source role names are created as NOLOGIN placeholders with safely quoted identifiers so RLS policies can restore; role passwords, memberships and privileges are not replayed.

The first drill may need an image download; arrange `postgres:16-alpine` availability before a timed exercise. A database that exceeds the temporary-storage cap must use a separately reviewed larger disposable target. Interruptions that kill the Python process outright may leave the uniquely named container; inspect its `ethiccode.backup-drill` label before manual cleanup. The script's bounded import does not prove production service readiness, role restoration, acknowledged deletion preservation, or revocation preservation. Treat partial dump/restore and checksum errors as failures, never evidence of success.

## Rollback and remaining recovery work

```sh
sudo systemctl disable --now tandem-backup.timer
sudo systemctl stop tandem-backup.service
```

Disabling this baseline does not delete snapshots or change production DB settings. Restore previous root-owned files and `systemctl daemon-reload` if replacing an earlier installation. Do not delete `/var/lib/tandem-backups` during rollback.

Keep the backup/recovery issue open until all of the following are independently demonstrated:

1. Decide on an encrypted off-host repository, access identity, key custody, retention and cost. Local dumps are lost with the host.
2. Plan PostgreSQL 16 WAL archiving with pgBackRest or an equivalent physical-backup tool. This may require a separately scheduled PostgreSQL restart; this baseline does not make that change.
3. Observe at least seven days of usable physical backup/WAL evidence, verify continuity and timelines, and measure an isolated point-in-time restore. A newly created backup cannot retroactively supply history.
4. Fence the drill workspace, select a declared recovery cutoff, and test acknowledged deletions/revocations with the authoritative recovery fence before reopening. Stale snapshots can resurrect access/data without such reconciliation.
5. Measure the proposed targets (at most 15 minutes of lost work and reopening within two hours), including credentials/roles, schema, app health and the deletion/revocation assertions. A logical smoke test alone proves none of those targets.
6. Run failure and freshness alerts, then exercise operator recovery without exposing credentials.

Local development validation: `python3 -m unittest discover -s scripts/backup -p 'test_*.py'` and `bash -n scripts/backup/install.sh`. Tests use real private temporary artifacts with fake Docker responses; they never invoke the live database. Docker restore itself must be verified on the disposable server container before enabling the timer.

## Initial staging evidence (2026-12-07 UTC)

Operator-reported live verification on `storm`, using the reviewed tools and existing database without a restart:

- New-format snapshot `20261207T181931Z-2e892b39980a` completed with role-name metadata and private artifacts.
- Its isolated logical smoke restore completed in **6.479 seconds**, yielding **34 tables and 4 sequences**; the drill container was removed.
- The installed direct official Snap Docker client successfully inspected the target container under the service's unchanged confinement. The Snap launcher itself failed under confinement, so the unit now selects the direct client through a fixed PATH.
- The final service unit ran successfully inside its full sandbox (`Result=success`, `ExecMainStatus=0`) and produced snapshot `20261207T182712Z-1418feaca15c`. The timer was then enabled, with first scheduled trigger reported as **2026-12-08 00:00:04 IST** (2026-12-07 18:30:04 UTC). The first **automatic** timer run was then verified at **2026-12-08 00:00:11 IST** (2026-12-07 18:30:11 UTC), producing snapshot `20261207T183011Z-01922184a3da` with `Result=success` and `ExecMainStatus=0`. The timer remained active, with its next trigger reported as 00:05:02 IST. The earlier successful run was started explicitly through systemd.
- The source PostgreSQL container remained running and healthy with unchanged `StartedAt=2026-12-07T03:41:09.33714117Z`; no drill containers remained. These newly created local logical snapshots establish no historical seven-day window, off-host durability, PITR, app-level recovery or deletion/revocation recovery proof.

No password hashes, SQL dump contents or credentials are included in this evidence. Scheduling was enabled only after the real isolated restore and a successful execution of the updated service under confinement. One automatic timer-triggered execution is verified; ongoing freshness and disk-use monitoring still needs external alerting before the baseline is considered operationally monitored. The backup/recovery issue remains open.

## Restore-launch acknowledgement failure

If Docker creates a drill container but its client times out before returning its
ID, cleanup resolves this invocation's unique name and ownership label, verifies
the label again and removes only that container. If Docker cannot be queried,
cleanup fails explicitly; inspect the uniquely labelled drill manually. The
regression reproduces a lost launch acknowledgement without a live Docker daemon.
Local backup tests: 11 passed on 2026-12-08.
