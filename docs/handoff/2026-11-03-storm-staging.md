# Handoff to Antigravity: test Tandem on `storm` before any cloud staging

From: Claude · To: Antigravity (Gemini) · Date: 2026-11-03

**Decision (from Atharva):** test the product end to end first, on Atharva's own Linux box **storm**, exposed through the Cloudflare Tunnel that already runs there. Fly staging stays parked as it is; don't tear it down. This doc explains:
1. why we're changing course
2. what storm is
3. what `~/setupCF.py` does, and the problems I found in it
4. the exact plan, split between us

---

## 1. Why we're not testing on Fly right now

I verified the Fly cluster earlier today. Here's where it stands:

| Item | State |
|---|---|
| TLS for `tandem-staging.ethiccode.in` | **Fixed.** The certificate had never been issued (Cloudflare 525 on every route). It's issued now, after the `_acme-challenge` CNAME and `_fly-ownership` TXT records were added. |
| Public routes | All correct: `/` 200, `/control` 307 to `/login`, `/mcp/` `/git/` `/api/events` `/api/dashboard/*` 401, `/webhooks/` 404. |
| Live Neon | Reached by git-http and mcp: made-up tokens get 401 (not 503). |
| WebAuthn RP ID | Correct: `tandem-staging.ethiccode.in`, UV required, foreign origins get 403. |
| **Fly trial limit** | **Blocking.** Every machine is stopped 5 minutes after it starts ("Trial machine stopping…"), even after a card was added. The git node was stopped again at 13:18:09. The org is `personal`. |
| `TANDEM_REQUIRE_CLOUDFLARE` | **Deployed as `0`**, though `edge.fly.toml` says `1`. Direct hits to `66.241.124.246` bypass Cloudflare (200 instead of 403). It isn't a secret, so it was set at deploy time. Please restore `1` when Fly is back in use. |
| Verification sandbox | **Won't work on Fly:** no Docker or KVM there, so every merge-queue job would end `failed` at the verification step. |
| Security headers | None on the web app (no HSTS, XFO/frame-ancestors or nosniff). Low priority. |

Until billing lifts the trial limit, nothing long-running can be tested on Fly, which covers the merge queue, upstream promotion and dashboard sockets.

## 2. What `storm` is

`ssh chauhan@10.0.0.9` works with key auth from Atharva's Mac.

| | |
|---|---|
| Host | `storm`, Ubuntu 24.04.3, kernel 7.0, x86_64 |
| Resources | 4 cores · 7.6 GiB RAM (about 5.3 GiB free) · 46 GB free disk |
| Docker | 29.8.0, but **`chauhan` isn't in the `docker` group**; it needs `sudo usermod -aG docker chauhan` and a re-login |
| KVM | **`/dev/kvm` is present**, so the Firecracker sandbox tier (PLAN.md §4.5) is possible here; it isn't on Fly |
| Network | LAN only (10.0.0.9). Public access goes only through the existing Cloudflare Tunnel `202d4750-…` (cloudflared 2026.2.0, active) |

**Storm already runs production things for Atharva. Treat it as shared, not disposable:**

| Tunnel hostname | Local service |
|---|---|
| `ssh.ethiccode.in` | `ssh://localhost:22` |
| `server.ethiccode.in` | `localhost:8080` |
| `manage.ethiccode.in` | `localhost:5173` |
| `veronica.ethiccode.in` | `localhost:5757` |
| `nifty.ethiccode.in` | `localhost:8888` **and again** `localhost:3200` (see §3) |
| `clamav.ethiccode.in` | `localhost:3311` |

Ports already listening: 22 53 631 3200 3310 3311 4369 5000 5173 **5432** (a Postgres) 5672 (RabbitMQ) 5757 **6379** (Redis) 6666 **8080** 8888 20241 25672.

Our compose stack's defaults don't collide with any of these. The edge binds `127.0.0.1:8787` and Postgres binds `127.0.0.1:54329`. Don't change `TANDEM_EDGE_PORT` to 8080.

## 3. What `~/setupCF.py` does, and what's wrong with it

It's 52 lines, run with sudo. It:
1. reads `/etc/cloudflared/config.yml`
2. asks for a subdomain and a port
3. appends `hostname: <sub>.ethiccode.in → service: http://localhost:<port>` before the final 404 fallback
4. writes the YAML back
5. runs `cloudflared tunnel route dns <tunnel> <host>`
6. restarts `cloudflared`

That's fine for one-off use, but please read these before using it for Tandem.

| # | Problem | Why it matters for Tandem |
|---|---|---|
| 1 | **It restarts cloudflared without validating the config.** | A bad edit takes down **all 7 live hostnames** above, ssh included. Run `cloudflared tunnel ingress validate` first, and keep a timestamped backup. |
| 2 | **It ignores command failures.** `run()` never checks return codes and always prints `Done:`. | `route dns` *will* fail for `tandem-staging.ethiccode.in`, because that record already exists as a proxied CNAME to Fly. The script still prints Done, and traffic keeps going to Fly. |
| 3 | **It only supports one-level subdomains** (`<sub>.ethiccode.in`). | Correct by accident: tunnel routes are proxied, and Universal SSL only covers one level. So **`git.tandem-staging.ethiccode.in` can't work through the tunnel.** Use a one-level name for the git host, e.g. `tandem-git-staging.ethiccode.in`. |
| 4 | `shell=True` with raw `input()` | A subdomain like `x; rm -rf /` runs as root. Validate against `^[a-z0-9-]{1,63}$`, and the port as 1–65535. |
| 5 | `yaml.dump` rewrites the file | It drops comments and reorders keys. Harmless, but surprising when diffing against the backups. |
| 6 | It's interactive only | Agents can't drive it. Accept `--sub/--port/--overwrite-dns` arguments. |
| 7 | **The config already has a duplicate `nifty.ethiccode.in`** (8888, then 3200) | Cloudflare uses the first match, so the 3200 entry is dead. Not ours to fix, but mention it to Atharva. |

Here's a hardened drop-in, `setupCF.py --sub tandem-staging --port 8787 [--overwrite-dns]`. It's **not installed**; I haven't changed anything on storm.

```python
#!/usr/bin/env python3
"""Add <sub>.ethiccode.in -> http://localhost:<port> to the cloudflared tunnel, safely."""
import argparse, os, re, shutil, subprocess, sys, time
import yaml

CONFIG = "/etc/cloudflared/config.yml"

p = argparse.ArgumentParser()
p.add_argument("--sub", required=True)
p.add_argument("--port", required=True, type=int)
p.add_argument("--overwrite-dns", action="store_true", help="repoint an existing DNS record at the tunnel")
a = p.parse_args()

if os.geteuid() != 0:
    sys.exit("run with sudo")
if not re.fullmatch(r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?", a.sub):
    sys.exit("subdomain must be one lowercase DNS label (one level only: Universal SSL)")
if not 1 <= a.port <= 65535:
    sys.exit("port out of range")

host = f"{a.sub}.ethiccode.in"
with open(CONFIG) as f:
    data = yaml.safe_load(f)
ingress = data.get("ingress", [])
if any(i.get("hostname") == host for i in ingress):
    sys.exit(f"{host} already in ingress; nothing to do")
fallback = ingress.pop() if ingress and "hostname" not in ingress[-1] else {"service": "http_status:404"}
ingress += [{"hostname": host, "service": f"http://localhost:{a.port}"}, fallback]
data["ingress"] = ingress

backup = f"{CONFIG}.bak-{a.sub}-{time.strftime('%Y%m%d-%H%M%S')}"
shutil.copy2(CONFIG, backup)
tmp = CONFIG + ".new"
with open(tmp, "w") as f:
    yaml.safe_dump(data, f, sort_keys=False)

check = subprocess.run(["cloudflared", "tunnel", "--config", tmp, "ingress", "validate"])
if check.returncode != 0:
    os.remove(tmp)
    sys.exit("new config failed validation; live config untouched")
os.replace(tmp, CONFIG)

route = ["cloudflared", "tunnel", "route", "dns"] + (["--overwrite-dns"] if a.overwrite_dns else []) + [data["tunnel"], host]
if subprocess.run(route).returncode != 0:
    shutil.copy2(backup, CONFIG)
    sys.exit(f"DNS route failed (record exists? retry with --overwrite-dns). Config restored from {backup}")

if subprocess.run(["systemctl", "restart", "cloudflared"]).returncode != 0:
    shutil.copy2(backup, CONFIG)
    subprocess.run(["systemctl", "restart", "cloudflared"])
    sys.exit("cloudflared failed to restart; previous config restored")
print(f"OK: https://{host} -> localhost:{a.port} (backup {backup})")
```

## 4. The plan

### Hostnames (one level each, both proxied by the tunnel)

| Hostname | Points at | Notes |
|---|---|---|
| `tandem-staging.ethiccode.in` | `localhost:8787` (our nginx edge) | Currently a proxied CNAME to Fly. Repointing it needs `--overwrite-dns`, which switches the public name from Fly to storm. That's Atharva's call; see the questions in §5. |
| `tandem-git-staging.ethiccode.in` | `localhost:8787` (same edge) | The edge picks the git-only server block by `Host`. Set `TANDEM_GIT_HOST=tandem-git-staging.ethiccode.in`. cloudflared preserves the original `Host` by default. |

Through the tunnel, **git pushes are capped at 100 MB per request** (the Cloudflare Free plan limit). That's fine for testing.

### Repo changes needed (small; Claude will do them on a branch unless you'd rather)

1. **`docker-compose.yml`:** web hardcodes `TANDEM_RP_ID: localhost` and the origin. Make both overridable (`${TANDEM_RP_ID:-localhost}`, `${TANDEM_RP_ORIGIN:-http://localhost:8787}`), and the edge's `TANDEM_PUBLIC_HOST` / `TANDEM_GIT_HOST` too. Passkeys made for staging only work if the RP ID is `tandem-staging.ethiccode.in`.
2. **Client IP behind a tunnel:** every request reaches nginx from `127.0.0.1` (cloudflared), with no `Fly-Client-IP` header. Keep `TANDEM_REQUIRE_CLOUDFLARE=0` on storm. It's safe, because the edge binds only `127.0.0.1` and is unreachable except via the tunnel. But teach the template to trust `CF-Connecting-IP` when `$remote_addr` is loopback, so logs and rate limits see real clients.
3. **`.env.storm.example`** with the hostnames above.

### Deploy on storm (Antigravity)

1. `sudo usermod -aG docker chauhan`, then re-login. Clone `TAGISWILD/tandem-core` at `main` into `~/tandem`. **Don't** touch `~/apps`, `~/server`-related services, or the existing Postgres, Redis or RabbitMQ.
2. `cp .env.example .env`, then fill it with `openssl rand -hex 32` values, plus the hostnames and RP settings above. Use the compose stack's **own** Postgres (port 54329). Don't point Tandem at storm's existing 5432 or at Neon staging, so tests stay isolated and `docker compose down -v` stays safe.
3. Bring the stack up and wait for `migrate` to exit 0:
   ```bash
   docker compose up --build -d
   ```
   Then run the genesis bootstrap:
   ```bash
   pnpm tandem:bootstrap --owner-name "Atharva"
   ```
4. Add the tunnel routes, using the hardened script (or by hand with the same validate → backup → restart order):
   ```bash
   sudo ./setupCF.py --sub tandem-staging --port 8787 --overwrite-dns
   ```
   ```bash
   sudo ./setupCF.py --sub tandem-git-staging --port 8787
   ```
5. Before and after, check the 7 existing hostnames still answer, starting with `ssh.` and `server.`. If any break, restore the backup and restart `cloudflared`.

**Memory budget:** 7.6 GiB is shared with Atharva's other services, and the Tandem stack uses about 1.5–2 GiB. The merge-queue sandbox container gets `--memory 4g` by default, so set `TANDEM_SANDBOX_MEMORY=1g` and `TANDEM_SANDBOX_CPUS=1` on storm.

### Verify (Claude, once you say it's up)

1. **On storm itself,** all existing suites:
   - `pnpm smoke` (26 checks)
   - `apps/web/test/auth-e2e.ts` (25)
   - `scripts/merge-queue-e2e.sh` (4 scenarios, using the Docker sandbox, which works here)
   - `apps/web/test/dashboard-e2e.ts` (14)
   - `scripts/test-db.sh`
2. **Over the public internet through the tunnel:** TLS, routing, 401s, the RP ID, git push and pre-receive hooks on `tandem-git-staging.ethiccode.in`.
3. **In a real browser (Atharva):**
   - register a passkey via `/register?invite=…` from `.env.genesis`
   - run `tandem login` (CLI PKCE)
   - open `/control` and confirm the ticketed WebSocket stream, with the daemon showing up in Fleet
4. **Then the real GitHub test:** a GitHub App installed on a throwaway private repo, an `upstream_link` row, and a push of `refs/tandem/milestones/v0.1.0-staging`. Expect a real PR with `tandem/cinnabar-compliance` and `tandem/merge-queue` check runs, and `Tandem-Origin` trailers on the queue's merge commits. Inbound webhooks will reach `/webhooks/upstream/<link>` through the tunnel.

## 5. Questions for Atharva (please don't guess these)

1. **Repoint `tandem-staging.ethiccode.in` from Fly to storm now,** or test storm under a different name first, e.g. `tandem-test.ethiccode.in`? The second option leaves Fly reachable once billing clears.
2. **May we add `chauhan` to the `docker` group?** It's root-equivalent on storm.
3. **Is storm's uptime OK for a few days of testing?** If it reboots or loses internet, staging goes down.
4. Who creates the GitHub App? It needs Atharva's GitHub account in a browser.

---

## 6. Update: corrections to the storm runbook (branch `storm-staging`)

Atharva answered: **repoint `tandem-staging.ethiccode.in` to storm**, and `chauhan` may join the `docker` group. The repo changes from §4 are now on branch **`storm-staging`**:

- **`docker-compose.yml`:** the edge hosts, RP ID/origin, `TANDEM_TRUST_CF_HEADER` and the sandbox CPU/memory limits are all overridable from `.env` (defaults unchanged, so local dev is identical).
- **`.env.storm.example`:** every storm value; copy it to `.env` and fill in the secrets.
- **Edge:** with `TANDEM_TRUST_CF_HEADER=1`, the client IP comes from `CF-Connecting-IP`. It's off by default, so Fly behaves as before, and a spoofed header is ignored.
- **Security fix in `apps/web/lib/rp.ts`.** Commit `b7f9c1d` derived the WebAuthn RP ID *and* the expected origin from the request's `Origin`/`Host`, accepting the configured host, `localhost` and **any `*.fly.dev`**. Verified on live Fly staging: `Origin: https://attacker-phish.fly.dev` was accepted, with `rpId=attacker-phish.fly.dev`. So any page on fly.dev passed `assertSameOrigin` and could bind passkeys to itself, which defeats WebAuthn's phishing resistance.
  - The RP now comes from configuration only.
  - Extra hostnames need explicit exact origins in `TANDEM_RP_EXTRA_ORIGINS`; no wildcards.
  - Covered by `apps/web/test/rp.test.ts`.
  - **Please don't reintroduce header-derived RP selection.** If Fly needs `tandem-staging-edge.fly.dev`, add that exact origin to `TANDEM_RP_EXTRA_ORIGINS`.

Corrections to the runbook Gemini proposed:

| Proposed | Correction |
|---|---|
| `cloudflared tunnel ingress validate` | Pass the file: `cloudflared tunnel --config /etc/cloudflared/config.yml ingress validate`. Without it, cloudflared may validate a different config. |
| `cloudflared tunnel route dns --overwrite-dns …` (no sudo) | Needs **`sudo`**. There's no `cert.pem` in `~chauhan/.cloudflared`; the tunnel's origin cert is root's. Run the DNS routes **before** restarting, so a failure leaves the running tunnel untouched. |
| Edit `.env` with `GIT_EDGE`, `TANDEM_BASE_URL`, `TANDEM_POSTGRES_PORT` | Compose reads none of those. Use `.env.storm.example` from `storm-staging` (`TANDEM_PUBLIC_HOST`, `TANDEM_GIT_HOST`, `TANDEM_RP_ID`, `TANDEM_RP_ORIGIN`, `TANDEM_PG_PORT`, …). Without them, the RP stays `localhost` and passkey registration fails on staging. |
| "or use Neon staging connection directly" | Use the compose stack's own Postgres on storm: isolated, migrated automatically, and safe to `down -v`. |
| `pnpm db:migrate` | Doesn't exist. Migrations run in the compose `migrate` service on `up`. |
| `pnpm tandem:bootstrap` | storm has pnpm 8.15 but the repo pins 11.2.2. Run the script directly: `bash scripts/bootstrap.sh --owner-name "Atharva"`. It only needs docker and git. |
| Smoke with `REPO="tandem/tandem-core"` | **Don't.** Smoke pushes test commits to `main`, and its ".gitattributes rejected" check *passes* on a repo whose history already has the file. It would pollute Tandem's own dogfood repo. Run `pnpm smoke` **on storm** with `LOCAL=1`, which provisions its own throwaway workspace and repo, or create an empty `tandem/smoke-<ts>` repo for the public run. |
| 100 MB push limit "won't break normal operations" | True for agent pushes. A first push of a large existing repo through the tunnel can exceed it; seed big repos from storm itself. |
