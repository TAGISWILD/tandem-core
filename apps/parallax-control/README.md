# Local agent control (prototype)

A separate local orchestration app in Tandem. Parallax remains the memory and
handoff engine, reached through its narrow authenticated HTTP boundary. This does
not change Tandem's cloud auth, Postgres schema, distributed auctions, merge queue,
Mission Control, daemon tunnels or production deployment. No PRISM dependency.

## What works

- Browser dashboard using the existing Cinnabar token stylesheet.
- Durable private SQLite job queue, serial execution and explicit configured
  executable profiles. Browser inputs can never choose a command, arguments,
  environment, working directory or backend URL.
- Prompts go to stdin through `spawn(..., shell:false)`. Parent control credentials
  are not inherited by jobs. Agent authentication uses its ordinary HOME config.
- Process-group cancellation, execution timeout and bounded discarded output.
  Raw stdout/stderr is neither stored nor sent to the browser.
- Idempotent submission keys; conflicting reuse is rejected. On restart, pending
  jobs become interrupted and are never automatically replayed.
- Metadata-only list. Terminal jobs automatically clear their prompt; an explicit
  Forget request action clears the retained idempotency fingerprint too. Old
  backups and WAL residue remain outside forensic erasure claims.
- Fixed local Parallax backend registry. Inspect status, read/preview approved
  understanding and explicitly take ownership as Tandem. Credentials remain in
  the backend. No automatic context forwarding to any model.

## Run privately

Node >=24 on macOS/Linux. Uses only Node built-ins; no package install is needed.
Create an owner-only directory outside any Git repository and an owner-only JSON
config. Set separate randomly generated URL-safe (32+ character) environment keys
`TANDEM_CONTROL_TOKEN` and `PARALLAX_CONTROL_TOKEN` in your private terminal. Never
place them in a URL, command argument, browser storage, committed config or job.
Set `TANDEM_CONTROL_CONFIG` to the absolute private config file.

Example **shape**, with your own absolute paths and already-approved executables:

```json
{
  "port": 8780,
  "database": "/private/owner-only-dir/jobs.sqlite",
  "profiles": {
    "probe": {
      "label": "Disposable local probe",
      "executable": "/absolute/path/to/python3",
      "args": ["-c", "import sys; print(len(sys.stdin.read()))"],
      "cwd": "/absolute/disposable-repository",
      "timeoutMs": 30000
    }
  },
  "backends": {
    "probe": {
      "url": "http://127.0.0.1:8765",
      "tokenEnv": "PARALLAX_CONTROL_TOKEN"
    }
  }
}
```

Start Parallax's `serve-control` in that disposable registered worktree using the
same Parallax token. Approve `tandem/local/http/v1` privately as described in
Parallax's `docs/local-control-api.md`; the dashboard cannot grant it. Then:

```sh
node apps/parallax-control/src/server.mjs
# or pnpm --filter @tandem/parallax-control start
```

Open the printed `http://127.0.0.1:8780` address and enter the controller key.
The browser gets a random HttpOnly SameSite=Strict eight-hour session cookie,
which is revoked on logout. Both browser and backend reject unexpected Host and
Origin; the Parallax backend refuses all browser Origins. No CORS, URL credentials,
telemetry, external scripts or cloud deployment. CSP confines dashboard resources
to itself. Use the separate tokens for the two boundaries.

For a real agent, explicitly configure its absolute executable, fixed
noninteractive args and a **dedicated disposable worktree**. Agent commands can
edit files and contact their configured model providers. This runner is process
supervision, **not an OS/network sandbox**. Do not aim a profile at sensitive work
or add permission-bypass flags by habit. There are no built-in production agent
profiles and nothing launches before an authenticated person queues a task.
The actual agent should use its own existing Parallax MCP tools and provider
approval to continue; the controller never launders its local approval into model
access. A web takeover makes Tandem the holder, so use it deliberately.

## Recovery and current limits

One process holds `<database>.lock` exclusively; starting another controller fails
closed. Graceful SIGINT/SIGTERM terminates the active process group and releases
the lock. A hard crash may leave a stale lock and orphan descendants. Inspect the
recorded controller PID and your job processes, terminate/verify those first,
then remove the stale lock manually. There is no automatic lock stealing, process
reattachment or job replay. Profiles must run in the foreground and wait for their descendants. A natural
leader exit does not trigger another group signal because a reaped process-group
ID can be reused; daemonized descendants can survive. A malicious executable can
also escape its process group. Success means the foreground command exited zero,
not proof of model task correctness or descendant cleanup.
Windows process-tree supervision is explicitly unsupported in this prototype.

Prompts are retained privately while queued/running, then cleared automatically
on success, failure, cancellation or interrupted recovery. Terminal metadata and
an idempotency fingerprint stay until the explicit Forget request action clears
the fingerprint. Queue limit is 32 outstanding jobs, prompt limit 24 KiB, visible history
100, output threshold 1 MiB, runtime 0.1 seconds to 30 minutes. The private queue
is local filesystem SQLite, not the distributed queue. Multiple isolated workers,
worktree provisioning, structured completion/save from a model, artifact review,
remote authorization and distributed recovery remain future work. No automatic
merge or production rollout is part of this app.

Run `node --test apps/parallax-control/test/*.test.mjs` for real process and wire
boundary tests. Parallax is not imported: protocol failures remain explicit.

Login has no rate limiter; the local boundary requires a strong random token.
Queue schema version 3 is explicit; unknown newer schemas fail closed.

If process-group signalling is refused, supervision attempts the owned leader
directly. If that also fails the job reports `stop_failed` and keeps the worker
occupied until the process actually closes; inspect processes manually.

## Workspace handoff workflow

The local controller now supports this concrete flow:

1. Configure a local Parallax backend for each disposable registered workspace.
   A configured executable profile may declare `"backend": "probe"` to bind its
   continuation references to that backend. Keep the profile's `cwd` equal to the
   workspace served by that backend. The controller cannot independently inspect
   that backend's hidden workspace path: this mapping is an administrator assertion.
2. Connect in the browser. Choose the workspace and create a Parallax task using
   **New task goal**. Creation requires the separate private Parallax approval.
   Alternatively load **Status**, choose an existing task ID and select it.
3. Choose a fixed executable profile and explicitly queue the initial work. The
   agent uses its own MCP approval and must save authored understanding before
   ending. A zero process exit is not proof that an understanding was saved.
4. Load Status and **Preview handoff**. Inspect the saved understanding, freshness
   warnings and changes. To launch a successor, choose a profile configured for
   this same workspace, check **Explicitly attach…**, and queue the next request.
   Only the task ID, understanding ID and backend label enter the successor's
   stdin, together with an instruction to validate them through its own approved
   MCP connection. Browser-rendered reasoning is never copied automatically.
5. Watch durable job status; cancel explicitly if needed. The optional **Take
   ownership as Tandem** action transfers ownership to the controller, not the
   successor agent. An agent continues using its own MCP session and atomic
   takeover. Skip controller takeover when you want a direct agent-to-agent handoff.

Task creation is journalled before dispatch. Reusing the same request ID and goal
returns its saved response without creating another task, including after restart.
Reusing the ID for a different workspace or goal is rejected. If dispatch may have
succeeded but the response was lost, that request stays `task_creation_uncertain`:
inspect Status and reconcile the task; do not issue a fresh ID blindly. This is
at-most-once dispatch, not a distributed exactly-once transaction. The browser
retains pending request IDs only while its page remains open; after reconnect or
reload inspect durable Status/jobs before submitting anything again.

Controller sessions are server-generated, persisted per backend and task, and
reused when selecting a prior task after restart. A task-creation request has its
own session so starting another task does not reuse an already-bound session.
Client-supplied session IDs cannot override these identities. Mutating selection,
creation and takeover operations are serialized per backend while in flight;
Parallax remains authoritative for generation and freshness checks. All state
belongs to the single authenticated local owner. This is not multi-user tenant
isolation or remote team authorization.

Queue schema 3 upgrades versions 0–2 in one transaction, including recovery updates and the version receipt. Failed migrations roll back; the exact pre-release partial-column state is also recoverable. It preserves existing acknowledged
job metadata and legacy retry fingerprints. Back up the private queue before an
upgrade. Unknown newer versions fail closed. Pending work becomes interrupted on
restart and is never silently replayed. The UI polls durable snapshots; it does
not infer completion from a socket event.

### Actual app capability matrix

| Client | Memory/handoff access | Controller launch/pause/control |
| --- | --- | --- |
| Codex desktop | Existing configured Parallax MCP connection | No desktop UI automation adapter; optional explicitly configured Codex executable profile is a separate CLI process |
| Claude desktop / Claude Code app | Existing configured Parallax MCP connection | No desktop UI automation adapter; optional explicitly configured Claude Code executable profile is a separate CLI process |
| Antigravity IDE | Existing configured Parallax MCP connection | No supported launch/pause adapter in this controller |
| Foreground executable profile | Can use its own approved MCP tools if configured | Queue, status, timeout and process cancellation; no interactive pause/resume or OS sandbox |

No CLI command or permission-bypass flag is preinstalled by this change. Provider
sign-in, app availability, MCP permissions and worktree registration are separate
requirements. Never point these profiles at a sensitive real checkout for the
first test, and never tunnel this loopback controller directly to the public web.

### Validation and remaining gates

Run `node --test apps/parallax-control/test/*.test.mjs` using Node >=24.
The tests exercise real child processes and loopback HTTP, version-one queue
upgrade, persisted controller sessions, metadata-only workspace-bound references,
creation replay/ambiguous-result fences, cancellation and interrupted restart.
A test backend is used for controller wire tests; those are not proof of a real
model completing work or of a desktop application being controllable.

Before closing issue #3, record a real two-agent task continuation (actual agents,
not protocol fixtures), inspect the saved successor understanding and changed
files, then restart/reconnect and prove that acknowledged work was not duplicated.
Hosted web authentication/remote workers, automatic worktree provisioning, artifact
review and production recovery remain separate work. No live staging changes or
production deployment are included here. The unrelated cloud Tandem source in
this repository remains unchanged.

An optional integration smoke also exercises a **real Parallax HTTP server** in a
throwaway Git repository/store: task creation, an authored fixture save, controller
selection/preview/takeover/read, controller shutdown/restart, preserved holder
identity and unchanged ownership generation. It needs a Parallax source checkout
with its source-compatible virtualenv and test fixtures, but never touches the
active store or installed app configuration:

```sh
PARALLAX_SOURCE=/absolute/path/to/parallax \
  /absolute/path/to/parallax/.venv/bin/python \
  apps/parallax-control/test/real-parallax-smoke.py
```

This smoke passed against Parallax `43f0010` locally. It explicitly reports
`actual_model_execution: false`; a real app-to-app task-success measurement remains
an acceptance gate, rather than being inferred from synthetic understanding data.
