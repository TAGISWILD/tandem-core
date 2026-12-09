# Storm hosting

Current release: receipt recovery from `1cd2c82`, merged through PR #8. See
[the latest release evidence](#receipt-recovery-release). The original deployment
evidence below remains historical.

## Initial deployment, 2026-12-08 IST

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

## Receipt recovery release

Deployed on 2026-12-09 at approximately 18:26 UTC (23:56 IST), then checked through
the public HTTPS endpoint after midnight IST. Source tree: `1cd2c82c74478b89b29bf1cb615e4c1a2e1b30fd`,
merged by [PR #8](https://github.com/TAGISWILD/tandem-core/pull/8) as
`ecbbf667841093c39b1756f1ab5802ae5a87ed96`.

Active release: `/home/chauhan/tandem-releases/receipt-1cd2c82`, selected by
`/home/chauhan/tandem-current`. Web image:
`sha256:cbfff110e1211ac718ef0ddb29a23ec2992c0c6c169f72211b2ad358db5b50b1`.
The matching previous web image is retained as
`tandem-web:pre-receipt-1cd2c82`.

### Release acceptance and preservation

- Exact candidate, isolated PostgreSQL 16.16: full M3 **10 passed in 119.60
  seconds**, zero skipped. Matching Parallax source: `a6e26bc`.
- Isolated PostgreSQL 16 SQL checks: all **26 migrations up/down/up**, data-plane
  and publication assertions, and 200-claimant lease race passed.
- Fresh pre-switch snapshot: `20261209T182635Z-55b70b2769fd`.
- Applied `20261207120000_parallax_submission_receipt.sql`; live migration count
  is now **26**. The app switched only after the additive function existed.
- Recreated only web with `--no-deps`. PostgreSQL start remained
  `2026-12-09T03:41:08.900007114Z`; Git HTTP start remained
  `2026-12-09T03:41:08.875320389Z`. Other services and unrelated applications were
  not recreated. Prior live features and private configuration were preserved.
- Homepage returns 200. Public unauthenticated receipt requests return 401.
- A synthetic publisher registered a source and submitted a publication through
  the live API. Own receipt returned applied/version 1; another publisher got
  null; receipt reads left revision/feed counts unchanged; token revocation
  immediately returned 401. Synthetic workspaces, principals, tokens and their
  fixture-only revocation markers were removed after validation.

Use the existing Snap launcher for **Compose**:
`/snap/bin/docker compose -f docker-compose.yml -f compose.host.yml ...`.
The direct Docker client remains appropriate for the confined backup service,
but did not discover Compose plugins in the operator's reduced PATH. Run saved
deployment scripts with stdin disconnected; an attached `compose run` must not
consume the remainder of a shell script streamed through stdin.

### Public-client ingress check

Cloudflare returns 403 text/plain to Python urllib's default User-Agent, while
an explicitly identified Parallax client reaches the protected API. This was
reproduced independently of application credentials. The client fix, [Parallax PR #40](https://github.com/TAGISWILD/parallax/pull/40),
merged as `60bfeca` after 1,227 unit tests and independent review. It identifies
sync and PKCE token-exchange requests as `parallax-ctx/<package version>`; it does
not loosen authentication or Cloudflare rules. The actual patched transport
passed authenticated synthetic publication/receipt/cross-publisher/revocation
checks through `https://tandem-staging.ethiccode.in`; fixtures were removed.
The installed desktop runtime and its memory store were not upgraded by this
server release.

### Off-host backup and deeper restore

An encrypted second copy of completed logical snapshots now exists on the
operator's Mac, separate from Storm. The local user LaunchAgent pulls every five
minutes while the Mac is awake, logged in and on the reachable local network.
It encrypts the SSH stream with age, decrypts in memory to verify all manifest
hashes, rejects stale/corrupt/unsafe archives, reserves 2 GiB of local free space,
retains eight days of recognized encrypted files, and emits local notifications
on failure transitions. This schedule does not promise a disaster RPO or an alert
while the Mac is offline. No backup payload, credential or recovery private key
is committed here.

Operator files: `~/Library/Application Support/EthicCode/TandemBackups/` and
`~/Library/LaunchAgents/in.ethiccode.tandem-offhost.plist`. The recovery identity
stays owner-private on the Mac; separate secure key custody still needs an
operator-owned offline copy. These are local operational artifacts, not a new
portable backup installer in this repository.

An encrypted off-host copy containing the source's acknowledged test-token
revocation was decrypted into a root-private disposable restore target. An
internal-only PostgreSQL 16 network restored the **original roles, password
hashes, role memberships, ownership and grants**, followed by the entire logical
database. A separate copy of the deployed web image connected with restored
credentials over SCRAM. The restored receipt was readable, the previously
revoked source session stayed unauthorized, and revoking a newly issued drill
session also returned 401. Result: **53 tables, five sequences, 7.342 seconds**.
All drill containers, network, decrypted artifacts and temporary credential files
were removed. This extends the earlier no-owner/no-privileges logical smoke;
it does not replace that smoke with a falsely broad recovery claim.

PostgreSQL 16 role-grant restoration preserved the source bootstrap role
`tandem`: initialize the disposable cluster with that role, then skip only its
single already-existing CREATE ROLE statement when applying globals. Keeping a
different bootstrap identity made the saved `GRANTED BY tandem` memberships fail.
No memberships were discarded and no runtime role was promoted to superuser.

Backup issue #2 **remains open**. Missing evidence includes seven days of usable
history, WAL/PITR continuity, an always-on off-host destination, independently
available freshness/disk alerts, separate recovery-key custody, and full Git,
OAuth/passkey and authoritative earlier-cutoff deletion/revocation recovery.
The measured SQL+web restore is not certification of those remaining systems.
