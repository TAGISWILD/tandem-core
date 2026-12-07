# Storm hosting — 2026-12-08 IST

The Parallax team backend is hosted as Tandem at
https://tandem-staging.ethiccode.in through the existing Cloudflare tunnel.
The deployment uses the `ethiccode-ssh` host alias.

## Source and preservation

Application source: `4efb9971661eff515096185011ee8291a859cca2`.
Release checkout: `/home/chauhan/tandem-releases/4efb997`.
The `/home/chauhan/tandem-current` symlink identifies this active release.
For service operations, use this directory and both Compose files:
`docker compose -f docker-compose.yml -f compose.host.yml <command>`.
The prior `/home/chauhan/tandem` checkout remains available and unchanged except
for Git fetch/worktree metadata. The release reconciles its `storm-staging`
source (`357eb9a`) with Parallax main (`5d64642`). GitHub sign-in, repository
browsing, collaboration, machines and agent ownership remain available.

The release has its own private environment file and a generated 32-byte
Parallax cursor key. Host settings and OAuth credentials are carried forward.
A local `compose.host.yml` retains the existing restart policies. Neither
configuration file is committed. Do not display resolved Compose configuration,
which contains database credentials.

## Validation before switching

- Workspace typechecks, production web and CLI builds passed.
- 78 JavaScript tests passed.
- Complete Parallax M3: 9 passed, zero skipped, in 62.29 seconds on PostgreSQL 18.3.
- Disposable PostgreSQL 16 Docker validation on Storm: all 25 migrations
  up/down/up, collaboration/identity/Parallax SQL assertions, and lease race
  (200 claimants, one grant) passed.
- Complete Parallax M3 on Storm PostgreSQL 16.15: **9 passed in 119.77 seconds,
  zero skipped**. The isolated run used the built web and orchestrator artifacts,
  separate role-bound services, and a temporary native database cluster.
  Server binaries were extracted into the validation directory without installing
  a system database service; the cluster was stopped and removed afterward.
- Pre-deployment snapshot `20261207T190354Z-d2163553430d` completed.
  Its isolated PostgreSQL 16 logical restore passed in 10.608 seconds with
  34 tables and four sequences. The restore-launch cleanup fix is installed.

## Live verification

Deployed at approximately 2026-12-07 19:13 UTC (2026-12-08 00:43 IST).
All nine new migrations applied; the live migration count is 25. Web, MCP,
events gateway, orchestrator and edge were recreated with `--no-deps`.
Git HTTP and PostgreSQL were not recreated. PostgreSQL remained healthy with
`StartedAt=2026-12-07T03:41:09.33714117Z`; its data volumes were preserved.
The existing Cloudflare tunnel and unrelated applications were not changed.

Public HTTPS checks passed: health and homepage return 200, the homepage shows
Parallax positioning, and the login page retains GitHub sign-in. Publications,
snapshot and MCP return 401 without credentials. A snapshot request with an
invalid bearer also returns 401, exercising the configured cursor key and
live SQL authorization path. These checks do not claim a user completed OAuth.
The initial Python urllib probe received 403 at the public endpoint; subsequent
curl checks succeeded. The positive authenticated scenarios were exercised in
the isolated full M3 acceptance run, not against existing user data.

All five recreated services retain `restart: unless-stopped`. The orchestrator
started its merge queue and upstream workers; the gateway resumed its outbox
consumer. No local controller endpoint was exposed.

Post-deployment snapshot `20261207T191406Z-a3af3276b0b3` also restored
successfully in isolation: 53 tables, five sequences, 7.327 seconds.
The backup timer remains active and no drill containers were left behind.

## Rollback

Old images are retained under `tandem-<service>:pre-parallax-4efb997` for web,
MCP, events gateway, orchestrator, edge and Git HTTP. Restore these tags to the
service image names and recreate only application services from the previous
checkout, keeping its environment and restart settings. Do not run Compose down,
remove volumes, or roll migrations down on the live database. The nine added
Parallax migrations are additive; leave them present during application rollback.
The previous restore helper is retained in the private root-owned rollback
folder `/var/lib/tandem-deploy-rollback/4efb997`.

## Evidence boundary

Local logical snapshots and one successful restore do not establish seven days
of recovery history, off-host durability, PITR or deletion/revocation recovery.
Actual model-to-model task success is a separate gate. Issues #2 and #3 remain
open. The local Parallax controller is not exposed by this deployment.
