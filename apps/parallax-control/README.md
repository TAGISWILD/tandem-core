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
Queue schema version 1 is explicit; unknown newer schemas fail closed.

If process-group signalling is refused, supervision attempts the owned leader
directly. If that also fails the job reports `stop_failed` and keeps the worker
occupied until the process actually closes; inspect processes manually.
