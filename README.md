# tandem-core

Agent-native version control and swarm coordination. Deployed at tandem.ethiccode.in.
The architecture and phase plan are in [docs/PLAN.md](docs/PLAN.md).

**Status:** Phase 0 (monorepo + local stack) and Phase 1 (ingress + staging config) are done.

## Layout

| Path | What |
|---|---|
| `apps/web` | Next.js control plane (`/`) |
| `apps/mcp` | MCP endpoint (`/mcp/`), Streamable HTTP |
| `services/git-http` | Git Smart HTTP (`/git/`) in Rust: auth plus a bridge to `git http-backend` |
| `services/orchestrator` | Merge queue, lease reaper, outbox relay (shell only for now) |
| `services/events-gw` | `/api/events` WebSocket gateway. Owned by Antigravity (PLAN.md §9) |
| `crates/merge-engine` | AST semantic merge (Phase 4) |
| `packages/cinnabar-tokens` | Cinnabar design tokens |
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

To create a repo:

```bash
docker compose exec -u tandem git-http git-http init-repo <workspace>/<repo>
```
