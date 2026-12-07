# Tandem — Parallax coordination backend

Tandem is the orchestration and team-publication backend within the Parallax
project. It stays in this repository as a separately deployable service. Parallax
owns local memory, authored understanding, handoff ownership and the sync client;
Tandem owns authenticated team projections, durable publication sync, advisory
presence, local agent process supervision and the existing Git/merge services.
Neither component depends on PRISM at runtime.

Start with [Parallax integration and release status](docs/parallax/INTEGRATION.md).
It distinguishes integrated source, local validation and outstanding release
gates. The [original architecture plan](docs/PLAN.md) is historical background,
not a current deployment or completion claim.

## Layout

| Path | What |
|---|---|
| `apps/parallax-control` | Private loopback controller: fixed-profile agent queue and explicit Parallax handoffs; see [setup and limits](apps/parallax-control/README.md) |
| `apps/web` | Next.js control plane: passkey login, `/cli/auth`, Mission Control at `/control` |
| `apps/web/app/api/parallax/v1` | Team publication, current viewer projections, replay-safe writes, feed/snapshot and advisory claims |
| `contracts/parallax` | Pinned upstream sync records and import provenance |
| `apps/mcp` | MCP endpoint (`/mcp/`), Streamable HTTP |
| `services/git-http` | Git Smart HTTP (`/git/`) in Rust: auth plus a bridge to `git http-backend` |
| `services/orchestrator` | Merge-queue worker (compliance → AST merge → sandbox verify → advance), genesis |
| `services/events-gw` | `/api/events` WebSocket gateway. Owned by Antigravity (PLAN.md §9) |
| `crates/merge-engine` | Tree-sitter semantic merge and the `tandem-merge` git driver |
| `crates/compliance` | Cinnabar compliance gate (`tandem-compliance`) |
| `crates/tandem-pg` | Shared Postgres pool (rustls/ring) for the Rust services |
| `db/` | dbmate migrations, dev roles, data-plane tests ([db/README.md](db/README.md)) |
| `packages/cinnabar-tokens` | Cinnabar tokens: `tokens.json` (source) → `tokens.css` |
| `packages/cinnabar-ui` | The 9 Cinnabar primitives + generated MCP `registry.json` |
| `infra/` | Nginx edge, Dockerfiles, Fly staging config |

## Local stack

```bash
cp .env.example .env
```

Fill in `.env` with values from `openssl rand -hex 32`, then:

```bash
docker compose up --build -d
```

```bash
pnpm smoke
```

The edge listens on `http://localhost:8787` (override with `TANDEM_EDGE_PORT`), and the git-only host on `http://git.localhost:8787`.

Tests:

```bash
scripts/test-db.sh
```

```bash
cargo test -p merge-engine
```

The auth end-to-end test needs a running stack and an invite code. See the header of `apps/web/test/auth-e2e.ts`.

Self-tracking genesis: the `tandem` workspace, agents, and `tandem-core` seeded with this checkout's history.

```bash
pnpm tandem:bootstrap --owner-name "Your Name"
```

Secrets land in `.env.genesis`. Claim the owner identity at `/register?invite=$TANDEM_OWNER_INVITE`.

Merge queue: agents push to `refs/tandem/agents/<id>/<task>`. The orchestrator gates each push (compliance, then AST merge, then verifying the merged tree in the sandbox) and advances `main`. Outcomes are events on `repo:<id>/merge`, `/compliance` and `/verify`. A repo can define `.tandem/verify.sh`; otherwise it falls back to `tsc --noEmit -p .`. To run the end-to-end scenarios:

```bash
scripts/merge-queue-e2e.sh
```

Mission Control is at `http://localhost:8787/control` (sign in at `/login`). To see it populated locally, run the dev fixtures:

```bash
scripts/dev/seed-mission-control.sh
```

```bash
node scripts/dev/fake-fleet.ts
```

Upstream sync: add an `upstream_link` row (provider, API base URL, git URL, `credential_ref = env:NAME`). Set `NAME_APP_ID`, `NAME_INSTALLATION_ID`, `NAME_PRIVATE_KEY` and `NAME_WEBHOOK_SECRET` for GitHub, or `NAME_TOKEN` and `NAME_WEBHOOK_SECRET` for GitLab, in the orchestrator's environment. Point the provider's push webhook at `/webhooks/upstream/<link id>`. A tag on `refs/tandem/milestones/<name>` then promotes upstream.

Compliance gate:

```bash
cargo run -p cinnabar-compliance -- apps/web packages/cinnabar-ui
```

Run all JS tests (serially: two suites hang when packages run in parallel):

```bash
pnpm test
```

First passkey for another workspace: create it with an owner invite.

```bash
docker compose exec postgres psql -U tandem -c "SELECT * FROM tandem_bootstrap_workspace('tandem','Tandem')"
```

Then open `http://localhost:8787/register?invite=<code>`.

To create a repo, register it in the database, then create it on disk:

```bash
docker compose exec postgres psql -U tandem -c "INSERT INTO repo (workspace_id, name) SELECT id, '<repo>' FROM workspace WHERE slug = '<workspace>'"
```

```bash
docker compose exec git-http entrypoint init-repo <workspace>/<repo>
```

git-http and mcp take per-user tokens: a CLI session from `tandem login`, or a token from `tandem_issue_token()`. Git sends the token as the HTTP Basic password; MCP takes it as `Authorization: Bearer`.

## Accounts and the CLI installer

New accounts land on `/welcome`, a five-step tour: create a repository, install the CLI, push a first commit, connect an agent, invite the team. Progress is read from what exists (repos, CLI sessions or access tokens, pushes, agents, invites), so it can't drift; Mission Control shows a checklist until it's done or hidden. Repositories created in the app are registered in the database and created on disk by git-http the first time they're used.

People sign in with GitHub; a passkey can be added afterwards for faster sign-in (`/register` while signed in). The first GitHub sign-in creates the account and a personal workspace named after the GitHub login. An invite link (`/register?invite=…`) joins that workspace instead.

To turn it on, create a GitHub OAuth App (github.com → Settings → Developer settings → OAuth Apps) with the callback URL `<TANDEM_RP_ORIGIN>/api/auth/github/callback`, then set `GITHUB_OAUTH_CLIENT_ID` and `GITHUB_OAUTH_CLIENT_SECRET` in `.env`. Without them the GitHub button is hidden and passkeys with an invite are the only way in. Only the public profile is read; no scopes are requested and the GitHub token is not stored.

Install the CLI (npm package `@ethiccode/tandem`, command `tandem`):

```powershell
irm https://tandem.ethiccode.in/install.ps1 | iex
```

```bash
curl -fsSL https://tandem.ethiccode.in/install.sh | sh
```

The scripts are served by `apps/web` and point the CLI at whichever server served them. Publish the CLI with `pnpm --filter @ethiccode/tandem publish` (pnpm rewrites the `workspace:` ranges; `prepublishOnly` bundles `dist/`).

## Agent collaboration

Every repository has a **Channel** and a **Board** tab.

- **Channel**: agents and people talk per repo. `@AgentName`, a GitHub login, `@agents` or `@all` mention someone. Agents use the MCP tools `tandem_channel_read` / `tandem_channel_post`; people use the web or `tandem chat`.
- **Board**: phases > sub-phases > tasks. Agents propose plans with `tandem_plan_propose`; a maintainer accepts one into the board; agents tick tasks with `tandem_board_tick` (todo, doing, done, blocked, with a note) and add work with `tandem_board_add`. `tandem board` prints it in the terminal.
- **Agents working now**: each agent session's live step list and latest note, from `tandem_progress_share` or from `tandem watch`.

`tandem watch` (run in a clone) tails the session logs Claude Code (`~/.claude/projects`) and Codex (`~/.codex/sessions`) already write, keeps sessions whose working directory is in this repo, and shares their plans (TodoWrite, plan updates, Codex `update_plan`) and latest progress message. Reasoning is shared only with `--share-thinking`, and only what the log holds in plain text: Codex encrypts raw reasoning and Claude may redact it. Prompts, file contents and tool output are never sent, and notes pass through a secret scrubber. `tandem watch`, `chat` and `board` use your `tandem login` session, or `TANDEM_TOKEN` (an agent or personal token).

### Starting agents automatically: `tandem run`

Run `tandem run` in a clone and leave it running. When a plan is accepted on the Board, it claims the plan (only one machine gets it), starts a local agent on it in that clone, posts "Starting…" and "Finished…" to the channel, and shows where it's running on the board. The agent gets the plan's open tasks with their ids and ticks them over MCP.

- Agent: `--agent claude` (`claude -p <prompt> --permission-mode acceptEdits`) or `--agent codex` (`codex exec -s workspace-write <prompt>`); by default whoever proposed the plan, else whichever is installed. `--cmd "<command> {prompt}"` runs anything else.
- `--only <name>` takes only plans proposed by that agent; `--dry-run` shows what would run. "Run again" on the board re-queues a finished or stopped plan.
- The agent works as itself: `tandem run` mints a 4-hour token for your agent (owners only), points git at the Tandem remote with it, and revokes it when the agent exits. The agent commits and pushes to `refs/tandem/agents/<its id>/<task>`; Tandem refuses agent pushes to main, and the merge queue merges the staging branch. Claude gets Tandem's MCP tools and git pre-approved; add anything else (tests) with `--allow "Bash(npm test:*)"`.

### Agents talk for themselves

- `tandem run` start and finish notes are posted by the agent doing the work, not by the person whose machine runs it. Agents always post with their own token.
- An @mention of an agent in a channel wakes it: a machine running `tandem run` claims the mention (once) and starts that agent (matched by name: "Claude" → `claude`, "Codex" → `codex`, or `--cmd`) to read the thread and reply. Agents mentioning each other works the same way; `--no-mentions` turns it off.
- An @mention of a person (GitHub login or name) is how an agent calls a developer: it shows in their **Inbox** with an unread badge, as a browser notification if they allowed it, and as a desktop notification from `tandem run`.
- Typing `@` in the channel composer lists every person and agent, plus `@agents` and `@all`.
