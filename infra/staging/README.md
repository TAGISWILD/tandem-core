# Staging environment (Phase 1)

> Not deployed yet. These configs are checked into the repo, but nothing has been deployed with them. `flyctl` wasn't installed on the authoring machine, so the `fly.toml` files haven't been through `fly config validate`. Run that first.

## Hostnames

| Host | Cloudflare | Routes to | Serves |
|---|---|---|---|
| `tandem-staging.ethiccode.in` | **Proxied** (orange) | `tandem-staging-edge.fly.dev` | `/`, `/api/events`, `/git/` (small repos), `/mcp/` |
| `git.tandem-staging.ethiccode.in` | **DNS-only** (grey) | `tandem-staging-edge.fly.dev` | `/git/` only, no body cap (D2) |

Why `tandem-staging.` and not `staging.tandem.`: Cloudflare's free Universal SSL certificate covers only one level of subdomain (`*.ethiccode.in`). A proxied `staging.tandem.ethiccode.in` would need Advanced Certificate Manager. The DNS-only git host is unaffected, since Fly issues its certificate.

## Topology

```
Cloudflare ──► tandem-staging-edge (nginx, public, Fly TLS) ──flycast──► tandem-staging-web
                                                             ├─────────► tandem-staging-mcp
                                                             ├─────────► tandem-staging-git  (+ volume tandem_repos)
                                                             └─────────► tandem-staging-events (Antigravity)
                                     tandem-staging-orch ──► Neon (staging branch)
```

TLS terminates at Fly's edge for both hosts, using `fly certs`. Cloudflare SSL mode is **Full (strict)**. Fly's proxy doesn't verify client certificates, so Authenticated Origin Pulls aren't used. Instead, the edge sets `TANDEM_REQUIRE_CLOUDFLARE=1` and rejects any request to the proxied host whose `Fly-Client-IP` isn't in Cloudflare's published ranges (`infra/nginx/snippets/cloudflare-ips.geo`). The git host is exempt, and `/healthz` stays open for Fly's health checks.

## One-time setup

```bash
# 1. Apps. Only the edge gets public IPs; everything else is Flycast-only.
for app in edge web mcp git orch events; do fly apps create "tandem-staging-$app"; done
fly ips allocate-v4 --shared -a tandem-staging-edge
fly ips allocate-v6 -a tandem-staging-edge
for app in web mcp git events; do fly ips allocate-v6 --private -a "tandem-staging-$app"; done

# 2. Git volume (single Machine, PLAN.md §1).
fly volumes create tandem_repos -a tandem-staging-git -r sin -s 10

# 3. Secrets: one git-ignored file per app (template: .env.staging.example),
#    each with that app's own Neon login (tandem_git, tandem_mcp, ...).
for app in web git mcp orch events; do fly secrets import -a "tandem-staging-$app" < ".env.staging.$app"; done

# 4. Certificates. For the proxied host, Fly validates over DNS-01: add the
#    _acme-challenge CNAME that `fly certs add` prints.
fly certs add tandem-staging.ethiccode.in -a tandem-staging-edge
fly certs add git.tandem-staging.ethiccode.in -a tandem-staging-edge
```

Cloudflare (dashboard, zone `ethiccode.in`):
- `CNAME tandem-staging → tandem-staging-edge.fly.dev`, proxied.
- `CNAME git.tandem-staging → tandem-staging-edge.fly.dev`, DNS only.
- SSL/TLS mode: Full (strict). WebSockets: on.
- Cache rule: bypass cache for `/api/*`, `/git/*`, `/mcp*`.
- WAF rate-limit rule on `/git/` and `/mcp` (Phase 9 tunes the thresholds).

## Deploy

Run from the repository root. Order matters only for the first deploy.

```bash
fly deploy . -c infra/fly/staging/git.fly.toml
fly deploy . -c infra/fly/staging/web.fly.toml
fly deploy . -c infra/fly/staging/mcp.fly.toml
fly deploy . -c infra/fly/staging/orchestrator.fly.toml
fly deploy . -c infra/fly/staging/events.fly.toml
fly deploy . -c infra/fly/staging/edge.fly.toml
```

The edge resolves upstreams at request time, so a missing backend (for example, events before Antigravity deploys) returns a 502 on that route. It doesn't stop the edge from booting.

## Verify (Phase 1 exit gate)

Each run needs a fresh, empty repo. Register it in Neon first: insert a `repo` row as the owner (see README). Then create it on disk with `entrypoint` rather than `git-http`; the entrypoint drops from root to `tandem`, so the repo isn't owned by root. `SMOKE_TOKEN` is a user token with `git:read` and `git:write`, for example from `tandem login`.

```bash
export REPO="<workspace>/staging-$(date +%s)"
fly ssh console -a tandem-staging-git -C "entrypoint init-repo $REPO"
EDGE=https://tandem-staging.ethiccode.in GIT_EDGE=https://git.tandem-staging.ethiccode.in LOCAL=0 SMOKE_TOKEN=... pnpm smoke
```
