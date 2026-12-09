# Tandem within Parallax

Status: receipt recovery is merged and deployed, verified on 2026-12-10 IST.
PRs #4–#8 are merged. Full PostgreSQL 16 M3 acceptance and authenticated public
receipt checks passed; see [current hosting evidence](HOSTING.md). The installed
Parallax runtime and full production recovery remain separate acceptance items.
This document supersedes the standalone phase/status claims in PLAN.md and the
original technical specification.

## Ownership and boundaries

| Responsibility | Owner |
| --- | --- |
| Private local memory, authored understanding, task selection, atomic handoff ownership, model approvals | Parallax (`parallax-ctx`) |
| Local fixed-profile agent execution, durable job receipts, cancellation and restart reporting | Tandem `apps/parallax-control` |
| Team identity, repository scope, publication review, current field-level projections, access revocation | Tandem web and PostgreSQL |
| Durable operation replay, commit-safe publication feed, snapshot/rebuild and recovery fences | Tandem server and Parallax sync client |
| Wake notifications and advisory team presence | Tandem events gateway; durable reads remain authoritative |
| Git hosting, semantic merge, compliance and sandbox verification | Existing Tandem services |

Keep the repositories and deployments separate. This is one Parallax product with
explicit service boundaries, not a Python/Node source merge. Neither service
requires PRISM at runtime. Do not rename persisted identity strings, environment
variables, npm package names or API paths as a branding exercise.

A local controller session is not a model session. A team advisory claim is not
Parallax task ownership. Neither a zero process exit nor an opaque socket wake
proves the task completed. Private reasoning is not automatically published.

## Integrated source

Import base: Tandem `80474ecbc5e6e8800deded2e766d31dbe412653c` (PR #1).
Integration base after reviewed merges: `f6d81e3585348e02451ff63c757595ebafffea7e`
(PR #5 includes the cleanup fix `d0a1c95`).

- [PR #4](https://github.com/TAGISWILD/tandem-core/pull/4), reviewed at
  `85769d6c9cba210c612e08d2e4533d74259c2953`: durable task creation, persisted
  controller identities and explicit workspace-bound successor references.
- [PR #5](https://github.com/TAGISWILD/tandem-core/pull/5), reviewed at
  `7701c390a82a4892315358c5c0c16371341a2f9f`, fixed and merged at `d0a1c95`:
  private local logical snapshots and an isolated restore smoke. The fix handles cleanup when
  Docker creates a drill container but its client times out before returning ID.
- Parallax P6 S01–S07 server patches, imported in order from Parallax
  `d9d3372` (full revision and SHA-256 inputs in
  [upstream.json](../../contracts/parallax/upstream.json)). Nine migrations,
  publication HTTP handlers, MCP projection adapters, the dedicated opaque wake
  path, maintenance worker, recovery command and tests now live in Tandem source.
- The original Parallax patch files are provenance, not a deployment mechanism.
  Further server changes belong here with matching client/contract tests.

The candidate also explicitly permits the existing esbuild install step and
updates affected dependencies to patched compatible versions. Runtime components
retain their existing names and configuration keys.

## Supported local flow

Follow [local controller setup](../../apps/parallax-control/README.md): start the
separately approved Parallax loopback service for a registered disposable worktree;
configure a fixed backend and foreground executable profile; create/select a task;
queue the initial agent; inspect its authored understanding; explicitly attach the
understanding/task identifiers to a successor profile for that workspace. The
successor uses its own Parallax approval and atomic takeover. The controller does
not transfer its approval to the model or control a desktop application's UI.

The controller is private loopback-only and single-owner. Never route it through
the public ingress as a shortcut to remote orchestration. Its SQLite queue stays
local. Reconnect reads durable status; ambiguous task creation is reconciled rather
than silently replayed.

## Team publication setup

1. Apply the complete dbmate migration history, including all nine `20261206*`
   migrations, to an isolated PostgreSQL 16 release candidate first.
2. Use the separate web, MCP, relay and worker logins described in
   [database roles and recovery](../../db/README.md). Runtime logins must not own
   protected tables or have SUPERUSER/BYPASSRLS. Only the web role serves current
   authorized projections; MCP forwards authenticated caller credentials.
3. Configure a private 32-byte hexadecimal `TANDEM_PARALLAX_CURSOR_KEY` for web and
   `TANDEM_PARALLAX_WEB_ORIGIN` for MCP. Compose has the wiring; provision secrets
   separately. Key replacement invalidates existing cursors and requires rebuild.
4. Deploy web, MCP, events gateway and orchestrator from the same tested source.
   The exact `/api/parallax/v1/wake` ingress route goes to the gateway. The worker
   must run to enforce payload purge and retention. Do not enable public traffic
   until role, replay, revocation, rebuild and recovery checks pass.
5. Configure the matching Parallax sync client. Explicit publication previews and
   independent review precede team visibility. Client retries retain operation
   identity; reads reauthorize fields; feed invalidation triggers snapshot rebuild.

The team API is `/api/parallax/v1`. The local controller's upstream
`/v1/tasks/*` and `/v1/continue/*` protocol is a different boundary. The general
legacy Tandem event fallback is not the publication feed.

## Quarantine-safe submission reconciliation

Parallax PR [#36](https://github.com/TAGISWILD/parallax/pull/36) needs
`POST /api/parallax/v1/ops/receipt` to resolve an uncertain submission without
sending its projection again. This matters when the local source was quarantined
or withdrawn after the original request reached Tandem. The S08 extension and
its exact upstream patch hash are recorded separately in `upstream.json`; the
original S01–S07 import remains unchanged.

Apply `20261207120000_parallax_submission_receipt.sql` before deploying the route.
The request contains only `scope` and `operation_id`. A current publish-scoped
human session can read only its own submit receipt within its workspace and
repository. The response contains the ticket, result and object version, never
projection content. Other publishers, repository mismatches, non-submit operations
and absent or pruned receipts return `receipt: null`. Missing publish permission,
revoked credentials and suspended serving remain unauthorized.

A retained receipt remains readable after its operation ticket expires, including
when its own `expires_at` has passed but physical pruning has not run.
Expiry closes mutation replay; this endpoint intentionally follows physical
metadata retention, not replay authorization. A null
receipt does not prove that an operation never committed, and this endpoint does
not resubmit, withdraw or approve anything. The Parallax client must keep its
uncertain-delivery guard until it can reconcile safely. Server rollout alone does
not migrate an installed Parallax store or upgrade its configured runtime.

## Validation

See [review and validation evidence](REVIEW.md) for exact heads, results and limits.
Useful repeatable commands from this repository:

```sh
pnpm install --frozen-lockfile
pnpm --filter @ethiccode/tandem build
pnpm typecheck
pnpm test
cargo test --workspace
python3 -B -m unittest discover -s scripts/backup -p 'test_*.py'
pnpm --filter @tandem/web build
pnpm audit
scripts/test-db.sh  # disposable Docker PostgreSQL 16; never a live database
```

The HTTP/feed/MCP/recovery/gateway integration suites require separate disposable
fixture databases and real web/MCP/gateway services. Their file headers and
[database guide](../../db/README.md) specify the environment. The recovery fixture
expects the migrated template database to be named `postgres` in its disposable
cluster. Do not run it against a shared or production cluster.

Parallax's `scripts/parallax-s09.sh` accepts `TANDEM_SOURCE` pointing here, and
`tests/benchmarks/parallax/gate.py M3` defines the complete Stage C gate. Preserve
both exact revisions in release evidence. Unit tests and a successful local HTTP
smoke cannot stand in for that complete gate.

For a disposable native run with a matching Parallax virtualenv, build the web
app and `cargo build -p orchestrator`, then run:

```sh
python3 scripts/test-parallax-m3.py \
  --parallax-source /absolute/path/to/parallax \
  --pg-bin /absolute/path/to/postgresql-16/bin
```

This runner creates its own empty cluster, migrates and seeds fixture databases,
launches web/MCP/gateways/the maintenance worker, invokes Parallax's M3 registry
(which rejects skips), and cleans up its processes and cluster. It never accepts
a live database URL. PostgreSQL 18 results are supplemental, not a PG16 release
certification. No model/provider execution is involved.

## Release gates that remain open

- Repeat complete PostgreSQL 16 acceptance for future source changes. The receipt
  release passed 10 M3 scenarios with zero skips; this is recorded in HOSTING.md.
- Record real agents completing a task continuation, inspect the successor's
  saved understanding and files, and prove restart/reconnect does not duplicate
  acknowledged work. Synthetic authored fixtures do not close
  [issue #3](https://github.com/TAGISWILD/tandem-core/issues/3).
- Prove the seven-day recovery window, off-host custody, freshness/disk alerts,
  ordinary write loss <=15 minutes, reopen <=2 hours, and zero lost acknowledged
  deletions/revocations. Local logical snapshots alone do not close
  [issue #2](https://github.com/TAGISWILD/tandem-core/issues/2).
- Cut over the installed Parallax runtime and local stores only under their
  matching reviewed migration procedure. The receipt server release is deployed;
  it did not upgrade desktop app configuration or local memory stores.

Remote multi-user orchestration, desktop launch/pause adapters, automatic worktree
provisioning and artifact approval remain separate features. They are not claimed
by the local controller or by the team publication API.
