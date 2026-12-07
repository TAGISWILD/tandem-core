# Database

Plain-SQL migrations in `db/migrations`, run with [dbmate](https://github.com/amacneil/dbmate) through `scripts/dbmate.sh` (Docker, nothing to install). The design is in PLAN.md §5 and §5.1.

## Roles

| Role | Who | Access |
|---|---|---|
| migration owner | `scripts/dbmate.sh` only | Owns every table and bypasses RLS. Never give it to a service. |
| `tandem_app` (group) | web (`tandem_web`), git-http (`tandem_git`), mcp (`tandem_mcp`) | RLS-scoped to one workspace per transaction. Pre-auth flows go through `SECURITY DEFINER` functions. |
| `tandem_relay` (group) | events-gw outbox consumer | Reads `event` across all workspaces and owns `event_cursor`. |
| `tandem_worker` (group) | orchestrator merge queue (`tandem_orch`) | Claims and finishes `merge_request` jobs and emits worker events, only through `SECURITY DEFINER` functions. |

Every request transaction sets its context first:

```sql
SELECT set_config('tandem.workspace_id', $1, true), set_config('tandem.principal_id', $2, true);
```

## Local

`docker compose up` runs the `migrate` service before `web` starts. `db/dev-init/10-roles.sh` creates the login users `tandem_web`, `tandem_git`, `tandem_mcp`, `tandem_events` and `tandem_orch`, but only when the Postgres volume is first created. If your volume predates Phase 2, recreate it:

```bash
docker compose down -v
```

Run the tests on a throwaway Postgres 16 (migrations up/down/up, 41 assertions, a 200-way lease race):

```bash
scripts/test-db.sh
```

## Neon

Use the **direct** (non-pooled) endpoint for migrations and the pooled endpoint for services.

Run the migrations:

```bash
DATABASE_URL="$DATABASE_URL_DIRECT" scripts/dbmate.sh up
```

Then create the login users once, as the Neon owner:

```sql
CREATE ROLE tandem_web LOGIN PASSWORD '...' IN ROLE tandem_app;
CREATE ROLE tandem_git LOGIN PASSWORD '...' IN ROLE tandem_app;
CREATE ROLE tandem_mcp LOGIN PASSWORD '...' IN ROLE tandem_app;
CREATE ROLE tandem_events LOGIN PASSWORD '...' IN ROLE tandem_relay;
CREATE ROLE tandem_orch LOGIN PASSWORD '...' IN ROLE tandem_worker;
```

Create the first workspace and its owner invite, as the owner:

```sql
SELECT * FROM tandem_bootstrap_workspace('tandem', 'Tandem');
```

Then open `/register?invite=<invite_code>` and create a passkey.

## Parallax publication roles

The publication migration creates `parallax_request`, `parallax_worker`, and
`parallax_maintenance` as NOLOGIN roles with routine grants only. The migration
owner holds the Parallax tables. Each table has RLS enabled and publication
runtime roles receive no direct table grants.

Compose binds the first two roles to the existing web and orchestrator logins
when the migration runs. If hosted logins were created after migration, run
these grants once using the provisioning role:

```sql
GRANT parallax_request TO tandem_web;
GRANT parallax_worker TO tandem_orch;
```

MCP and the event relay need no Parallax database grants. For maintenance,
grant `parallax_maintenance` to separately provisioned named operator logins.
The hold routine records the database login, workspace, reason and timestamp
in the same transaction as suspending service. Keep migration owner credentials
out of all application connections.


### Viewer projections

The web read API uses `parallax.read_projections` in a repeatable-read
transaction. The bearer digest identifies a current Tandem CLI principal with
`parallax:read`. List, search, and JSON export return `access_generation`,
`total`, and a page of projections. The single-publication response includes its
current revision and the same access generation. For delayed reads, keep the
publication ID and resolve it through this routine at delivery time.

Store independently grantable values as flat JSON scalars. Represent list or
evidence fields with flat keys so grants cannot expose a nested object. Use
`reference.` and `derived.` keys for references and derived values, and register
every input as an exact publication, revision, and field in
`parallax.projection_dependency`. Undeclared dependent fields stay hidden. The
read policy removes fields whose dependencies are missing or inaccessible,
including transitive dependencies. Review still covers the meaning of free text.

Write the projection and its dependencies before inserting the approval. The
approval captures their digest. Serving requires the explicitly selected
`current_revision_id`, the latest approval, and a matching digest. Grant
changes advance the workspace access generation independently of approval.
Publication writers must take the workspace feed-head lock before changing
visibility rows so the access-generation update shares the same lock order.


### Mutation and replay

Authenticate with a Tandem CLI bearer token. POST `{ "scope": "<repo UUID>" }`
to `/api/parallax/v1/ops/ticket` to reserve one server-generated operation ID
for the calling principal and repository. The ticket expires after seven days
and belongs to the current recovery epoch. Save the ID with the local outbox
item before submitting or retrying it.

POST `/api/parallax/v1/ops` with `operation_id`, `scope`, `object_type`,
`object_id`, `action`, `expected_version`, `protocol_version` (1), `depends_on`
(an array of operation UUIDs), and `payload`. The server supplies actor and
request digest. Use `null` as the expected version when creating an object.
An existing publication needs its exact version. Dependencies must have applied
under the same principal and repository. An unavailable dependency leaves the
bound request retryable without a receipt. Reorder equivalent dependencies or
JSON object keys freely, and resend the same semantic payload on a retry.

| Action | Object | Payload |
|---|---|---|
| `register_source` | `source` | Empty object. Returns generation 0. |
| `submit` | `publication` | `source_id`, `source_generation`, `revision_id`, `preview_confirmed: true`, flat scalar `projection`, and `dependencies` (each has `field_name`, target `publication_id`, target `revision_id`, and `target_field`). |
| `approve` | `publication` | `revision_id` and `grants`. Each grant has `field_name` and an optional `principal_id`. Omit the principal for a team grant. |
| `reject`, `quarantine`, `withdraw` | `publication` | `revision_id`. |
| `revoke_grant` | `publication` | `revision_id`, `field_name`, and optional `principal_id`. |
| `delete` | `publication` | Empty object. |

An exact retry is authorised again and returns the original minimal receipt.
A version conflict preserves the proposed payload in the protected conflict
table and returns a conflict receipt with the observed version. HTTP 409 may
instead be a protocol error such as ID reuse or an unavailable dependency. HTTP
410 requires reconciliation. An unsupported protocol returns the supported
version and export path. Approved projections remain available through the read
API. Suppression is transactional. Source deletion, physical purge, and
scheduled retention cleanup are covered by S07.


### Commit-safe publication feed

The workspace state row serializes feed writers. Allocate the next position
while holding that row lock, then insert the entry in the same transaction.
Database triggers reject gaps, inserts without a reservation in the current
transaction, and reservations without an entry at commit. A rollback frees
the position for reuse. The mutation and receipt commit with the entry.

The private `parallax.feed_window(workspace, after, limit)` helper reads the
committed head and an ordered page from one database snapshot. It advances
`scanned_through` only over rows returned by the scan. Public pull must validate
the cursor's workspace, epoch, retention and access generation, and reproject
entries for the current viewer before delivery. Use a single repeatable-read
transaction for scanning and projection. The page's JSON sequence positions
are strings to preserve bigint precision.

On a disposable migrated database, set `PARALLAX_TEST_DATABASE_URL` to the
fixture owner connection and `PARALLAX_TEST_WEB_DATABASE_URL` to the
`tandem_web` login connection. Run these from `apps/web`:

```sh
pnpm test:parallax-feed
pnpm bench:parallax-feed
```

The tests use independent sessions and PostgreSQL's wait graph to verify
writer ordering. The benchmark excludes ticket issuance and HTTP and reports
committed submissions per second and p95 database round-trip latency.


### Pull and snapshot API

Set `TANDEM_PARALLAX_CURSOR_KEY` to a 32-byte hex key shared by all web
replicas. Generate it with `openssl rand -hex 32` and provision it as a secret
in hosted deployments. The setting enables only the feed and snapshot
routes. Rotating it makes existing cursors rebuild.

GET `/api/parallax/v1/snapshot` returns the viewer's projections, a watermark
cursor, and the access generation from one repeatable-read transaction.
GET `/api/parallax/v1/feed` uses that watermark or the last returned cursor.
Feed pages contain current projected entries and `has_more`. Their opaque
cursor advances over raw feed positions, including filtered entries.
Workspace, principal, recovery epoch, generation and position stay inside
the authenticated encrypted cursor.

An expired cursor, a retention gap, or an old recovery epoch returns HTTP
410. A changed access generation returns HTTP 409. Rebuild from a fresh
snapshot in both cases. Hidden publications and raw tombstones are omitted
from the wire. Access invalidation and rebuilding clear formerly visible
content. Direct projection reads continue to use current authorization.


### Live wake-ups and advisory claims

Connect to `/api/parallax/v1/wake` by WebSocket with the Tandem CLI token
in the Authorization bearer header. The workspace is derived from the
token. The first frame and each later wake are exactly `{"type":"wake"}`.
Pull the durable feed and any repository claims of interest when woken.
Reconnects start with a fresh wake. No cursor or projected content travels
over this socket.

The gateway polls the committed Tandem outbox stream version and current
presence at 500 ms intervals and reauthenticates the subscriber on delivery.
The dedicated gateway uses this stream. General event fan-out drops its records
before serialization or Redis delivery. Each gateway replica observes independently.

GET `/api/parallax/v1/claims?repo_id=…` returns active claims and the server's
`as_of` time. PUT `/api/parallax/v1/claims` takes `repo_id`, `session_id`,
`task_id`, `expected_generation`, and `ttl_seconds` (1 to 300). Use null
expected generation when starting a claim, then the returned decimal string
when renewing. The server binds the holder to the authenticated principal.
Read requires `parallax:read` and writing requires `parallax:publish`.
Claims from distinct sessions may coexist on the same task. Expiry hides
presence while retaining the session, task, and generation record.

Run the two-gateway integration and latency test against a disposable
migrated database with `TANDEM_S06_TEST_DATABASE_URL` (fixture-owner URL),
`TANDEM_S06_TEST_WEB_ORIGIN`, and comma-separated `TANDEM_S06_TEST_WAKE_URLS`.
From the root run `node --test services/events-gw/src/__tests__/parallax-e2e.ts`.

### Withdrawal, deletion and recovery

Parallax /api/parallax/v1/ops accepts three lifecycle mutations. Use withdraw
with a publication ID and a payload revision_id, delete with a publication
ID, or delete_source with a source ID. The expected version for delete_source
is its source generation. At commit, the
operation suppresses affected projections, invalidates older access
generations and records the retired identity. Withdrawn or deleted
identities remain retired after their receipts and feed entries expire.

The orchestrator starts the Parallax maintenance worker when DATABASE_URL
is configured for its tandem_orch login. It checks once a minute for purge
and retention work. It removes suppressed payloads, dependent fields and
affected queued conflict proposals from the active database. Parallax
search and export are generated from authorized projections, so those
surfaces follow transactional suppression. The pilot has no separate
server search index or vector store. The worker also expires operation
tickets and receipts and maintains the 30-day feed window and 90-day
deletion and revocation log windows. The distinct retired identity records
remain available beyond those windows. Keep the worker running to meet the
24-hour active-store purge target, and enforce the separate seven-day
backup window in the hosted database configuration.

Restore procedure for one workspace:

1. Isolate the restored database from all traffic and background writers
   outside the recovery command. Verify its snapshot timestamp against
   the backup service and confirm the other database is the surviving
   authoritative primary. If either fact cannot be established, keep the
   restore isolated.
2. Fence authoritative writes for the workspace, including Tandem's
   identity and access administration, and preserve the primary. Keep the
   fence in place through cutover. Use operator database logins in
   parallax_maintenance on both endpoints.
3. Set TANDEM_PARALLAX_AUTHORITY_DATABASE_URL and
   TANDEM_PARALLAX_RESTORE_DATABASE_URL. From the Tandem root run:

   `node apps/web/scripts/parallax-recover.ts WORKSPACE_UUID BACKUP_TIMESTAMP_ISO`

   The command holds the target first, then the authoritative workspace.
   It transfers current authorization and retired identity metadata using
   direct database connections. The restore stays held until it has
   reconciled the metadata, purged suppressed payloads and rotated its
   recovery epoch. Existing access tokens are revoked and clients must
   authenticate again and rebuild from a fresh snapshot.
4. Check the restored workspace's recovery audit and access before routing
   traffic to it. The authoritative workspace stays held. If the command
   exits with an error, keep the target isolated and resolve the issue
   before another attempt. A backup gap over 15 minutes or a recovery
   attempt exceeding two hours leaves the target held.

Run the deletion and restore drill with TANDEM_S07_TEST_DATABASE_URL set
to the owner URL of a disposable, migrated PostgreSQL instance. The owner
must be able to create test databases and roles. From the Tandem root run
`node --test apps/web/test/parallax-recovery-e2e.ts`.

## Reading the outbox

`seq` is assigned before commit, so under concurrency a lower `seq` can commit after a higher one. A `WHERE seq > $last` cursor would skip it permanently. Cursor on `(tx, seq)` instead, using `tandem_events_since(last_tx, last_seq, limit)`. It returns only events below the current snapshot's xmin, a prefix that can no longer change. Within one stream, order by `stream_version`.
