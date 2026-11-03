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

## Reading the outbox

`seq` is assigned before commit, so under concurrency a lower `seq` can commit after a higher one. A `WHERE seq > $last` cursor would skip it permanently. Cursor on `(tx, seq)` instead, using `tandem_events_since(last_tx, last_seq, limit)`. It returns only events below the current snapshot's xmin, a prefix that can no longer change. Within one stream, order by `stream_version`.
