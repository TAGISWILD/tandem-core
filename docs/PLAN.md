# Tandem — System Design, DevOps & AST/UI Implementation Plan

> Historical standalone Tandem design. For current ownership, integrated Parallax capabilities and release gates, see [Parallax integration](parallax/INTEGRATION.md).

Status: **Rev. 3.** Phases 0–4, 6 and 7 are on `main`. Phase 8 (upstream sync engine and the Mission Control dashboard) is built on branch `phase-8`; see its status note below.
Rev. 2 changes: GitLab support and customer-repo sync (D7, §8.0), Firecracker/gVisor tiers (D6, §4.5), and `sand`/`rausch` adopted as public token names (D1, §3.2).
Rev. 3 changes:
- D1–D7 finalized.
- Cinnabar native palette is primary; `sand`/`rausch` are internal aliases (§3.2).
- Postgres host is Neon (§4.4).
- Lockfile regeneration (§6.8) and migration-collision gate (§6.9) added.
- WebAuthn passkeys and the `tandem-cli` login flow added (§5.1, built in Phase 2).
- Staging host renamed to `tandem-staging.ethiccode.in`, because Cloudflare Universal SSL covers only one subdomain level.
- On Fly, TLS terminates at Fly's edge, and the Nginx edge listens on plain HTTP (see `infra/staging/README.md`).
- `.gitattributes` enforced at genesis (§7).
- `chip` and `search-pill` specs approved (§3.4).
Owner: Claude (Systems / DevOps / AST / Design System). Peer: Antigravity (event brokering, telemetry, CNP auction, worktree automation).
Date: 2026-11-03

---

## 0. Decisions (all FINALIZED in rev. 3)

D2–D7 are approved as written. The table keeps the original reasoning for reference.

| # | Question | Proposal |
|---|----------|----------|
| D1 | **Token names vs. published values.** The brief (rev. 2) asks for `sand.50–800` and `rausch.500/750`. The live page at ethiccode.in/cinnabar (fetched 2026-11-03) has no such scales. It defines **Sindoor `#F2542D`, Obsidian `#0B0B0D`, Graphite `#16161A`, Paper `#F7F7F5`**, with **Parkinsans + JetBrains Mono**. | **FINAL (rev. 3):** Cinnabar's native semantic palette is primary: `color.accent` = Sindoor `#F2542D`, `color.bg` = Obsidian `#0B0B0D`, `color.surface` = Graphite `#16161A`, `color.paper` = Paper `#F7F7F5`. Typography is Parkinsans + JetBrains Mono. `sand.*` / `rausch.*` stay as **internal aliases** only (§3.2). |
| D2 | Git Smart HTTP behind Cloudflare's proxy. Cloudflare caps request bodies at 100 MB on Free/Pro plans and 500 MB on Enterprise, so big pushes fail. | Keep `/git/` working through the proxy for small repos. Also expose `git.tandem.ethiccode.in` as **DNS-only** (grey cloud) and send it straight to Nginx. |
| D3 | Lease semantics | Leases are **advisory**. The merge engine still decides what is safe to merge. A lease only cuts down collisions; it never guarantees correctness. |
| D4 | Language for the merge engine | **Rust** (`tree-sitter` crate, ships natively, runs as a sidecar called over gRPC). Fallback: TypeScript with `web-tree-sitter` if the team wants a single language. |
| D5 | Contract with Antigravity | The Postgres event store is the system of record. Antigravity's broker fans out events from it (outbox pattern). The broker is never the source of truth. |
| D6 | Sandbox isolation: Firecracker vs gVisor. gVisor is a user-space kernel, not a microVM, and its isolation is weaker than Firecracker's. | Run **untrusted agent and customer code in Firecracker** (E2B, or self-hosted on bare metal with KVM). Use **gVisor (`runsc`) only for Tandem's own first-party jobs**, such as lint and the compliance gate, where faster startup matters more. Fly Machines are already Firecracker VMs, so nested KVM isn't available there. |
| D7 | Upstream targets | Support **GitHub and GitLab** (cloud plus self-managed) behind one `UpstreamProvider` interface (§8). Each customer workspace links its own upstream with its own credentials. |

---

## 1. Architecture overview

```
                    ┌──────────── Cloudflare (DNS, TLS, WAF, WS) ────────────┐
 browser / agents → │ tandem.ethiccode.in            git.tandem.ethiccode.in │ (DNS-only)
                    └───────────────┬───────────────────────────┬────────────┘
                                    ▼                           ▼
                           ┌──────────────── Nginx (edge on Fly) ───────────────┐
                           │ /         → web (Next.js)                          │
                           │ /api/events → events-gw (WebSocket, Antigravity)   │
                           │ /git/     → git-http (git-http-backend + authz)    │
                           │ /mcp/     → mcp-server (Streamable HTTP)           │
                           └──┬──────────┬───────────┬───────────┬──────────────┘
                              ▼          ▼           ▼           ▼
                           web      events-gw    git-http     mcp-server
                              \          |           |           /
                               └──── orchestrator (Fly Machines, long-running) ───┐
                                      │  merge-engine (Rust sidecar, gRPC)        │
                                      │  sync-worker (GitHub App)                 │
                                      │  lease-reaper / outbox relay              │
                                      ▼                                           ▼
                           PostgreSQL 16 (multi-tenant)      Bare repos on Fly Volume (NVMe, POSIX)
                                                             /data/repos/<ws>/<repo>.git
                                      │
                                      ▼
                           E2B sandboxes (Firecracker) — builds, tests, typecheck, compliance gate
```

**Fly Volumes attach to one Machine only.** Git storage therefore lives on a single *git-node* Machine that runs `git-http`, `orchestrator` writes, and `merge-engine`. Plan for growth:

- **v1:** one git-node in a single region, with snapshot backups.
- **v2:** shard repos across several git-nodes by `hash(repo_id)`. A `repo_location` table holds the routing.

---

## 2. Phases

Each phase ends with an exit gate. The next phase starts only after its gate passes.

### Phase 0 — Foundations (week 1)
- Monorepo `tandem-core` (pnpm + Cargo workspace):
  - `apps/web`, `apps/mcp`, `services/git-http`, `services/orchestrator`, `crates/merge-engine`, `packages/cinnabar-tokens`, `packages/cinnabar-ui`, `infra/`.
- Secrets live in `.env` files, which are listed in `.gitignore` and loaded with `dotenv`. `.env.example` is committed. In prod, Fly secrets are injected as env vars. Nothing is hardcoded.
- Local stack: `docker compose` runs Postgres, Nginx, web, mcp, git-http, and orchestrator.
- **Exit:** `docker compose up`, then you can clone and push an empty repo through `/git/`.

### Phase 1 — Infra & ingress (weeks 1–2)
Configs are in §4. Done when TLS, the WebSocket upgrade, git clone/push, and the MCP handshake all work on staging (`tandem-staging.ethiccode.in`).

### Phase 2 — Data plane (weeks 2–3)
Schemas in §5, with migrations via `sqlx` or `dbmate` (plain SQL, reviewed). Covers:
- RLS policies
- the append-only trigger
- the outbox relay that hands events to Antigravity's broker

**Exit:** a property test of 10k concurrent `claim_entity` calls produces no double-grant.

Phase 2 also delivers the auth from §5.1:
- WebAuthn RP endpoints
- the `/cli/auth` page
- the PKCE code exchange
- the `api_token` lookup, which replaces the bootstrap token

**Auth exit:**
- `tandem login` works end to end with a platform passkey.
- A replayed or expired code is rejected.
- Downgrading a role takes effect on the next request.

#### Phase 2 status (2026-11-03)

**Built and tested:**

- **Migrations** (`db/migrations`, dbmate): tenancy and RBAC, the event store, auth, and leases.
  - `scripts/test-db.sh` runs them up → down → up, then 41 security assertions and a 200-way lease race (exactly 1 grant).
- **WebAuthn and CLI login:**
  - RP endpoints, `/register` (first passkey via invite), `/cli/auth`, and the PKCE code exchange.
  - `apps/web/test/auth-e2e.ts` drives all of it through the edge with a software P-256 authenticator: 25 checks, including replayed assertions, forged signatures, wrong PKCE verifiers, burned codes, regressed counters and bad origins.
- **Merge engine** (`crates/merge-engine`):
  - Tree-sitter extraction for TS, TSX and Python, the 3-way matcher, and byte-range splicing.
  - Recursive merging of class and interface bodies, union of import specifiers, and Python decorator order rules.
  - Re-parse validation and line-merge fallbacks.
  - `tandem-merge` git merge driver.
  - 30 tests, plus `tests/git-driver.sh`, a fixture where stock git conflicts and the driver merges cleanly.

**Deviations from the sketches in §5 (all intentional):**

- **`event.seq`** comes from a sequence. PG16 doesn't allow identity columns on partitioned tables.
- **Per-stream versions and the hash chain** live in `event_stream`, guarded by a row lock. A `UNIQUE (stream, version)` can't span monthly partitions.
- **The outbox cursor is `(tx xid8, seq)`**, read below the snapshot xmin through `tandem_events_since()`.
  - A plain `seq > last` cursor permanently skips events that commit out of `seq` order.
  - **Antigravity:** `outbox-consumer.ts` needs to switch to this read (see `db/README.md`).
- **Extra tables:** `role_scope` (the scope cap per role), `principal_invite` (first registration), `webauthn_challenge` and `cli_auth_request`.
- **Extra token kind:** `web_session`, for browser sessions.
- **Pre-auth access** goes only through `SECURITY DEFINER` functions. `tandem_app` can't read token hashes, challenges or codes.
- **Rust toolchain** is 1.97, because `tree-sitter` 0.27 needs 1.90 or newer.

**Per-user tokens in the services (done):**

- **git-http** checks every request against `api_token` through `tandem_authenticate()`.
  - The repo is resolved inside a transaction scoped to the token's workspace, so RLS hides other tenants' repos (404).
  - Fetch needs `git:read` and push needs `git:write` (403 otherwise). Browser `web_session` tokens are rejected.
  - The shared pre-receive hook (`core.hooksPath`, shipped in the image) limits agent-role principals to `refs/tandem/agents/<self>/*`.
- **mcp** verifies bearer tokens the same way and passes the caller's identity to tools through `extra.authInfo`.
- Each service has its own database login (`tandem_git`, `tandem_mcp`) in the `tandem_app` group.
- `scripts/smoke.sh` provisions two tenants plus human, agent and viewer tokens, and runs 26 checks.
- Only events-gw (Antigravity) still uses `TANDEM_BOOTSTRAP_TOKEN`.

**Still open in Phase 2:**
- **The CLI in `apps/cli`** (Antigravity) still reads `?token=` from its loopback callback. It must use the §5.1 contract instead:
  1. Open `/cli/auth?port=&state=&code_challenge=<S256>&scopes=&device_label=`.
  2. Receive `?code=&state=` on the loopback callback.
  3. Exchange it with `POST /api/auth/cli/token {code, code_verifier}`, which returns `access_token`.
- **TS decorators** are still merged as text within their entity. Python already follows the §6.4 order rules.
- **Merge corpus.** The 500-scenario corpus and the sandbox typecheck gate (§6.7) belong to Phase 4 proper.

### Phase 3 — Self-tracking bootstrap (week 3)
See §7. From here on, every Tandem change is recorded in Tandem's own event store.

**Status (2026-11-03): built.** `pnpm tandem:bootstrap` runs `orchestrator genesis`, then creates the repo on disk, then seeds it. Re-runs are safe.
- **Genesis** (the `tandem_genesis()` function) creates, in one transaction:
  - the `tandem` workspace
  - the human owner, plus `claude` and `antigravity` as agents
  - the `tandem-core` repo row
  - an owner invite bound to the pre-seeded owner, so a passkey claims that identity rather than creating a new one
  - `system.genesis`, version 1 of the workspace stream, whose hash is the chain root (`db/tests/genesis.sql` recomputes it)
- **Tokens:** agent and owner tokens are minted and written to `.env.genesis` (mode 600, git-ignored). Only their hashes are stored.
- **The bare repo** `tandem-core.git` gets the shared policy hooks, `merge.tandem.driver = tandem-merge %O %A %B %P`, and `info/attributes` mapping `*.ts`/`*.tsx`/`*.py` to it.
  - `%P` (the path) is needed because it picks the grammar.
  - A bare repo has no work tree, and Debian's git 2.39 predates `attr.tree`, so server-side merges read attributes from `info/attributes`.
- **Verified end to end:** `claude` and `antigravity` pushed concurrent appends to the same file on their own staging refs. `git merge-tree` on Tandem's server merged them cleanly through `tandem-merge`, while stock git conflicts on the same refs.
- **Staging:** on Neon, run `orchestrator genesis` with `TANDEM_ADMIN_DATABASE_URL` set to the direct owner endpoint, then `entrypoint init-repo tandem/tandem-core` on the git node.

### Phase 4 — AST merge engine (weeks 3–6)
See §6. Work order:
1. TypeScript entity extraction
2. Python entity extraction
3. The 3-way matcher
4. Splicing and re-parse validation
5. Conflict events
6. The `merge` driver integration

**Exit:** a corpus of ≥500 real merge scenarios, mined from public TS/Python repos plus synthetic agent swarms. Targets:
- 0 silent-wrong merges, checked by typecheck plus tests in the sandbox
- an auto-resolve rate measured against `git merge-file` as the baseline

### Phase 5 — Leases over MCP (week 5, parallel)
Tools in §6.6. Built together with Antigravity's CNP loop: winning an auction implies a lease claim.

### Phase 6 — Cinnabar token layer & component registry (weeks 4–6, parallel)
See §3.

**Status (2026-11-03): built.**
- **`packages/cinnabar-tokens`:** `tokens.json` is the source of truth. `tokens.css` is generated from it, and a test fails if the two drift.
  - OKLCH is computed from the published hex (Sindoor = `oklch(0.656 0.201 34.8)`).
  - WCAG AA is asserted for every text pairing.
  - Easing curves are labelled `proposed`, because the published page gives durations only.
  - `sand`/`rausch` stay internal.
- **`packages/cinnabar-ui`:** the 9 primitives as React components, styled with tokens only.
  - `registry.json` holds AST blueprints extracted with the TypeScript compiler API: props with types, defaults and docs; the JSX tree; class names; the tokens each CSS section uses; full source.
  - The web app's pages now use these components.
- **MCP:** `tandem_get_design_tokens` (optional `group`) and `tandem_get_component` (omit `name` to list all 9). Tested over an in-memory MCP transport.

### Phase 7 — Compliance gates (week 6)
See §3.5. Runs in the E2B sandbox as a required check before a branch can be promoted.

**Status (2026-11-03): built, and wired into the sequential merge queue.**

*Merge queue:*
- **Enqueue:** git-http's shared `post-receive` hook runs `git-http enqueue`.
  - It calls `tandem_merge_enqueue()` as the pushing principal, under RLS.
  - Every push emits `git.ref.updated`. A push to `refs/tandem/agents/*` also queues a `merge_request` and emits `merge.queued`, replacing anything still queued for that ref.
  - The pusher sees `queued for merge into main (merge request #N)` in its `git push` output.
- **Worker:** `services/orchestrator` (`queue.rs`, role `tandem_worker`) claims one job at a time per repo, in FIFO order. A partial unique index enforces this across workers. For each job:
  1. **Compliance** on the candidate's changed TSX/TS/CSS files, linked in-process. On failure it emits `compliance.violation` per finding, naming the pushing agent, then `merge.rejected`.
  2. **3-way merge.** It fast-forwards when possible. Otherwise `git merge-tree` runs in the bare repo, so `merge=tandem` paths go through `tandem-merge`. On conflict, the engine re-runs per path and `merge.conflict` carries the entity keys.
  3. **Verification of the merged commit**, which is exactly what would land, rather than the candidate alone. The genesis `.gitattributes` rule is checked first. `sandbox.rs` streams `git archive` into a container with no network, a read-only root, all capabilities dropped and CPU/memory/pid/time limits, then runs `.tandem/verify.sh` or `tsc --noEmit -p .`. Emits `verification.started` and then `verification.passed` or `verification.failed`, with the output tail.
  4. **Advance:** a `git update-ref` compare-and-swap, then `merge.completed`. If the target moved, the job is requeued (max 3 attempts). Stale `running` jobs are recovered when the worker starts.
- **Tests:** `db/tests/merge_queue.sql` covers queue semantics (14 assertions). `scripts/merge-queue-e2e.sh` covers four scenarios on the live stack:
  - concurrent appends AST-merged (stock git conflicts on the same pair)
  - rogue CSS rejected, with violations addressed to the agent
  - a type error rejected, with TS2322 in the event
  - a true conflict on `function:one`
- **Local-dev caveat:** the worker reaches Docker through the host socket, which is root-equivalent on that host. Production swaps the Firecracker/E2B tier in behind the same `Sandbox` interface.

*The checker:*
- **`crates/compliance`** (`tandem-compliance`) parses TSX/TS and CSS with Tree-sitter. Rules:
  - `raw-color`: hex, `rgb()`/`hsl()`/`oklch()` and friends; named colors in CSS
  - `font-family`
  - `tailwind-arbitrary`
  - `inline-style`
  - `off-scale`: an error off the scale, a warning for on-scale literals
  - `raw-element`: in `apps/` only
- **Escape hatch:** `cinnabar-allow: <rule> <reason>`. The reason is mandatory, and waived findings are still reported.
- **Events:** `--emit-events` appends every finding as `compliance.violation` on `repo:<id>/compliance`, through `tandem_append_event` under RLS. Verified: 11 events from a rogue fixture.
- **Dogfood:** the web app and the component library pass their own gate, as a cargo test.
- **Next:** the orchestrator runs it on candidate diffs before promotion (§6.9 gate set).

### Phase 8 — Upstream sync (weeks 6–8)
See §8. GitHub ships first, then GitLab (cloud, then self-managed).

**Exit:** a round-trip test on both providers. It promotes a milestone, takes an upstream hotfix inbound, and runs a loop-prevention check.

**Status (2026-11-03): built.**

*Upstream sync* (`services/orchestrator/src/upstream`, migration `…130000_upstream_sync`):
- **`UpstreamProvider`** (§8.0): GitHub and GitLab behind one interface. GitHub uses an App JWT (RS256) to mint an installation token, then pull requests and check runs. GitLab uses an access token, merge requests on the URL-encoded project path, and commit statuses. Secrets are named by `credential_ref = env:NAME` and read from the environment; the database never holds them.
- **Promoter:** a push to `refs/tandem/milestones/<name>` (humans only, enforced by pre-receive) queues a `promote` job for every link of the repo. The worker:
  1. mints a credential
  2. pushes to `tandem/<name>` upstream, passing the token through `GIT_CONFIG_*` env vars so it never appears in argv
  3. opens or updates the PR/MR, or with `direct_ff` fast-forwards the target, never forced
  4. posts the gates: `tandem/cinnabar-compliance` over the whole tree, and `tandem/merge-queue` from the queue's result for that commit
- **Loop prevention:** the merge queue now always makes a merge commit, fast-forwards included, carrying `Tandem-Origin: <merge.queued seq>`. Inbound webhooks (`POST /webhooks/upstream/<link>`) are verified with an HMAC or token and deduplicated by delivery id. The worker then fetches into `refs/tandem/upstream/<link>/<branch>`:
  - commits with the trailer count as ours, and provider merges whose parents are all known count as echoes; if nothing else remains, the push is ignored (`upstream.echo_ignored`)
  - anything foreign goes through the normal merge queue as the `upstream-sync` service
- **Tests:** `tests/upstream.rs` (8) runs against mock GitHub/GitLab APIs and real bare repos; the mock verifies the JWT with a key pair generated per run. `db/tests/upstream.sql` adds 12 assertions.
- **Not exercised against real github.com / gitlab.com yet.** That needs a GitHub App installation and a GitLab token on a test repo.

*Mission Control* (`apps/web/app/control`, `/login`):
- **Data:** it seeds from `/api/dashboard/snapshot` (RLS-scoped), then stays live on `/api/events`.
  - The browser gets a 60-second `ws_ticket` from `/api/dashboard/ticket` (same-origin only) and sends it in the WebSocket subprotocol, never the URL. The session cookie stays HttpOnly.
- **Gateway changes (events-gw, Antigravity's service; changes are additive):**
  - It verifies per-user tokens with `tandem_authenticate` (relay role) and pins each socket to its workspace, for both events and telemetry.
  - It stamps telemetry with the sender's workspace, ignoring the payload's claim, and fans it out to `telemetry` subscribers, with a snapshot on subscribe. The bootstrap token stays an unscoped service identity.
  - The daemon's CLI-session token is now accepted too; before this change only the bootstrap token was.
- **Panels:** the task DAG (from `task.created.depends_on`, a new optional field), the CNP auction pipeline (CFP → Bidding → Awarded), fleet telemetry rings grouped Mac/Windows/Linux, the live merge queue and an activity feed. All built from `@tandem/cinnabar-ui` and passing the compliance gate.
- **Tests:** `test/mission.test.ts` (6, reducer) and `test/dashboard-e2e.ts` (14, through the edge), plus `__tests__/scoping.test.ts` (3, gateway).
- **Gap:** the CNP arbiter (`packages/arbiter`) emits only in-process today. Its host needs to append `task.*` / `cnp.*` events for live auctions. `scripts/dev/seed-mission-control.sh` and `scripts/dev/fake-fleet.ts` are dev fixtures.

### Phase 9 — Hardening
Covers:
- backups and restore drills (volume snapshots plus `git bundle` exports)
- load test: 200 agents, each committing at 1 Hz
- chaos tests: kill the git-node mid-push, and expire a lease mid-edit
- SLOs and paging

---

## 3. Cinnabar integration

### 3.1 Source of truth
`packages/cinnabar-tokens/tokens.json` uses the W3C Design Tokens (DTCG) format. Style Dictionary generates three outputs from it:
- CSS custom properties
- a TS `const` map
- `cinnabar.registry.json`, which the MCP server and compliance gate read

### 3.2 Color in OKLCH
Hex values are the published ones. The OKLCH values are converted at build time and checked in CI with `culori`. The numbers below are approximate.

| Token | Hex (published) | OKLCH (approx.) | Role |
|---|---|---|---|
| `color.accent` (`sindoor`) | `#F2542D` | `oklch(0.66 0.20 35)` | Signature accent, focus ring |
| `color.accent.hover` | `#FF6A44` | `oklch(0.71 0.19 37)` | Hover |
| `color.accent.text-light` | `#C93D1A` | `oklch(0.57 0.18 35)` | Accent text on light (AA) |
| `color.bg` (`obsidian`) | `#0B0B0D` | `oklch(0.15 0.004 285)` | Dark base |
| `color.surface` (`graphite`) | `#16161A` | `oklch(0.20 0.007 285)` | Raised surface |
| `color.line` | `#232328` | `oklch(0.25 0.008 285)` | Hairlines, gridlines |
| `color.paper` | `#F7F7F5` | `oklch(0.97 0.003 106)` | Light base, dark-mode text |
| `color.text.muted` | `#A1A1AA` | `oklch(0.71 0.014 286)` | Muted text |
| `status.success` | `#22C55E` | `oklch(0.72 0.19 150)` | State only |
| `status.pending` | `#EAB308` | `oklch(0.80 0.16 86)` | State only |
| `status.failed` | `#E11D48` | `oklch(0.59 0.22 13)` | State only |
| `status.new` | `#F2542D` | = accent | State only |

**Internal alias layer (D1, final).** App code and the MCP registry expose only the semantic tokens above (`color.accent`, `color.bg`, `color.surface`, `color.paper`, …). `sand.*` / `rausch.*` are internal aliases. They live in `tokens.json` under the `alias` group and are never emitted into the public registry. The `sand` ramp interpolates in OKLCH from published `paper` down to published `graphite`. The endpoints and `rausch.*` values are the published hex values exactly. The in-between steps are generated.

| Token | OKLCH | Maps to |
|---|---|---|
| `sand.50` | `oklch(0.97 0.003 106)` | `paper` `#F7F7F5` |
| `sand.100` | `oklch(0.93 0.004 106)` | generated |
| `sand.200` | `oklch(0.86 0.005 286)` | ≈ series-2 `#D4D4D8` |
| `sand.300` | `oklch(0.71 0.014 286)` | `text-muted` `#A1A1AA` |
| `sand.400` | `oklch(0.62 0.012 286)` | ≈ faint `#8A8A93` |
| `sand.500` | `oklch(0.45 0.010 286)` | generated |
| `sand.600` | `oklch(0.25 0.008 285)` | `line` `#232328` |
| `sand.700` | `oklch(0.20 0.007 285)` | `graphite` `#16161A` |
| `sand.800` | `oklch(0.15 0.004 285)` | `obsidian` `#0B0B0D` |
| `rausch.500` | `oklch(0.66 0.20 35)` | `sindoor` `#F2542D` |
| `rausch.400` | `oklch(0.71 0.19 37)` | `sindoor-hover` `#FF6A44` |
| `rausch.750` | `oklch(0.57 0.18 35)` | light-mode accent text `#C93D1A` |

Components use **semantic** tokens (`color.surface`, `color.accent`, …). Those resolve to `sand.*` / `rausch.*`, which in turn hold the raw values. The compliance gate (§3.5) also rejects raw-scale tokens in app code, so theme swaps happen in one layer.

**Data viz series:**
- series 1: `#F2542D`
- series 2: `#D4D4D8`
- series 3: `#7C93C3`
- series 4: `#C9962E`
- series 5: `#8A8A93`

**CI contrast check:** every text/background pairing listed in the registry must pass WCAG 2.2 AA.

### 3.3 Other tokens
- Type: `font.sans = "Parkinsans", system-ui, sans-serif` for all reading text. `font.mono = "JetBrains Mono", ui-monospace, monospace` for **data only**: IDs, SHAs, amounts, timestamps.
- Type scale: 64/700, 48/700, 36/600, 24/600, 18/400, 16/400, 14/400, mono 13/400.
- Space: 4, 8, 12, 16, 24, 32, 48, 64.
- Radius: xs 6, sm 12, md 16, lg 20, xl 24, pill 999.
- Motion: fast 150ms, base 200ms, panel 300ms, loader 2400ms.
- Focus ring: 3px accent. Minimum touch target: 44×44.

### 3.4 The 9 core primitives
The registry gives each component an entry like this:

```jsonc
{ "name": "button", "variants": [...], "sizes": [...], "states": ["default","hover","focus","active","disabled","loading"],
  "props": { ... }, "tokens": ["color.accent", "radius.pill", ...], "a11y": { "role": "button", "minTarget": 44 } }
```

| Component | Variants / key props | Notes |
|---|---|---|
| `button` | `primary` (accent fill), `secondary` (graphite + line), `ghost`, `danger`; `size: sm/md/lg`; `icon`, `loading` | Pill radius per Cinnabar |
| `card` | `filled` (graphite, r=20, 1px line), `interactive` (accent border on hover) | 300ms transition |
| `search-pill` | `placeholder`, `shortcut` (`Ctrl K`), `onSubmit` | Built from Cinnabar's "search (Ctrl K)". **Spec approved rev. 3** |
| `chip` | `selectable`, `removable`, `selected` | Tandem extension, not in published Cinnabar. **Spec approved rev. 3** |
| `badge` | `success / pending / failed / new`; outline + status dot | Status color only, never decorative |
| `input` | `text/email/amount`; `invalid`, `hint`, `prefix/suffix` | Filled, with a glow ring on focus |
| `avatar` | `shape: circle (person) / square (org)`; `presence` | Green dot for online |
| `select` | single/multi, searchable | Keyboard nav, ARIA listbox |
| `empty-state` | `icon`, `title`, `body`, `action` | Also covers 404 and error states |

Implementation: React with Radix primitives for behavior, styled **only** with token CSS vars.

Every entry ships with:
- a Storybook story covering the full state matrix
- a Playwright visual snapshot, light and dark
- an axe a11y check

### 3.5 AST-level compliance gate
A Tree-sitter pass over TSX, CSS, and CSS-in-JS on every candidate commit. It is the same engine as §6.

**Block** (hard fail):
- Literal colors anywhere in `apps/web/**` outside `packages/cinnabar-tokens`. That means any hex, `rgb()`, `hsl()`, or `oklch()` literal, plus named colors.
- `px` values in spacing, radius, or font-size props that aren't on the scale.
- `font-family` other than the token vars.
- Inline `style={{…}}` with visual properties.
- Raw `<button>`, `<input>`, or `<select>` in app code when the matching registry component exists.
- Tailwind arbitrary values like `bg-[#…]` and `p-[13px]` (if Tailwind is adopted, its theme is generated from tokens).

**Warn** (allowed, flagged):
- Unknown classNames.
- Status colors used for decoration.

**Escape hatch:** `// cinnabar-allow: <rule> <reason>`. Every use is logged as an event and requires a reviewer.

Gate output is a structured `compliance.violation` event, so agents can fix their own violations without human review.

---

## 4. Infra configs (sketches, not final)

### 4.1 Nginx
```nginx
map $http_upgrade $connection_upgrade { default upgrade; '' close; }

upstream web        { server web.internal:3000;        keepalive 32; }
upstream events_gw  { server events.internal:8080; }
upstream git_http   { server git-node.internal:8081; }
upstream mcp        { server mcp.internal:8090; }

# Trust real client IP from Cloudflare only (list kept in sync by a cron job)
include /etc/nginx/cloudflare-realip.conf;   # set_real_ip_from ...; real_ip_header CF-Connecting-IP;

server {
  listen 443 ssl http2;
  server_name tandem.ethiccode.in git.tandem.ethiccode.in;
  ssl_certificate     /etc/ssl/origin.pem;   # Cloudflare Origin CA; Full (strict)
  ssl_certificate_key /etc/ssl/origin.key;

  location /api/events {
    proxy_pass http://events_gw;
    proxy_http_version 1.1;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection $connection_upgrade;
    proxy_read_timeout 3600s;  proxy_send_timeout 3600s;
  }

  location /git/ {
    client_max_body_size 0;           # bounded upstream by Cloudflare on proxied host
    proxy_request_buffering off;      # stream packs
    proxy_buffering off;
    proxy_read_timeout 900s;
    proxy_pass http://git_http;       # authz + git-http-backend (see 4.3)
  }

  location /mcp/ {
    proxy_pass http://mcp;
    proxy_http_version 1.1;
    proxy_buffering off;              # Streamable HTTP / SSE
    proxy_read_timeout 3600s;
    proxy_set_header Connection "";
  }

  location / {
    proxy_pass http://web;
    proxy_http_version 1.1;
    proxy_set_header Connection "";
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-Proto https;
  }
}
```
Cloudflare settings:
- SSL mode **Full (strict)**, using an origin certificate.
- WebSockets on.
- No caching on `/api/*`, `/git/*`, or `/mcp/*`.
- WAF rate limits on `/git/` and `/mcp/` (per token, not per IP).
- Authenticated Origin Pulls (mTLS), so only Cloudflare can reach Nginx on the proxied host. The DNS-only `git.` host is protected by token auth plus a Fly IP allowlist.

### 4.2 Docker (git-http service)
```dockerfile
FROM rust:1.82-slim AS build
WORKDIR /src
COPY . .
RUN cargo build --release -p git-http -p merge-engine

FROM debian:bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates tini && rm -rf /var/lib/apt/lists/*
RUN useradd -r -u 10001 tandem
COPY --from=build /src/target/release/git-http /src/target/release/merge-engine /usr/local/bin/
USER tandem
VOLUME /data/repos
ENV GIT_PROJECT_ROOT=/data/repos GIT_HTTP_EXPORT_ALL=1
ENTRYPOINT ["/usr/bin/tini","--","git-http"]
```

### 4.3 git-http request flow
1. Authenticate the token. It is a PAT, an agent token, or a short-lived JWT issued by the orchestrator.
2. Resolve `workspace/repo` from the path.
3. Check RBAC for read or write.
4. Write to the event store: `git.push.received` before the push, and `git.ref.updated` after.
5. The `pre-receive` hook runs in-process:
   - reject pushes to protected refs (`refs/heads/main`), which only the orchestrator can promote
   - reject non-fast-forward pushes to `refs/tandem/agents/*` unless the lease owner is pushing
6. `post-receive` sends a gRPC call to the orchestrator, which enqueues the merge and the compliance check.

Repo layout:
- `refs/tandem/agents/<agent_id>/<task_id>`: agent staging
- `refs/heads/*`: integrated
- `refs/tandem/milestones/*`: verified, eligible for upstream promotion

### 4.4 Fly.io
- Apps: `tandem-edge` (Nginx), `tandem-web`, `tandem-mcp`, `tandem-events` (Antigravity), `tandem-git` (one Machine plus a volume `repos`), `tandem-orch`.
- Database: **Neon Postgres (final, rev. 3).** It provides PITR, branching for staging and preview databases, and logical replication for the outbox. The app connects through Neon's pooled endpoint; migrations and the outbox relay use the direct endpoint, because transaction-pooling doesn't support session-level advisory locks and replication.
- Volume backups:
  - daily Fly snapshot
  - hourly `git bundle --all` per repo to object storage (R2)
  - a restore drill each month

### 4.5 Sandboxes (Firecracker / gVisor, per D6)

| Tier | Runtime | Used for | Boot target |
|---|---|---|---|
| `untrusted` | Firecracker microVM (E2B, or self-hosted `firecracker-containerd` on a KVM host) | Agent builds, customer tests, anything that runs repo code | < 1 s from snapshot |
| `first-party` | gVisor `runsc` container | Compliance gate, AST lint, token build | < 300 ms |

- One sandbox per verification job. It starts from a template image with a pre-warmed dependency cache. Firecracker snapshots are restored per language toolchain.
- It gets the repo through a read-only, single-use token scoped to one commit.
- Network egress is deny-by-default, with an allowlist of package registries only.
- Limits: wall clock 10 min, CPU 2 / memory 4 GB.
- Results come back as a structured `verify.result` event.

---

## 5. PostgreSQL schemas

Every tenant table carries `workspace_id`. Row-level security uses `current_setting('tandem.workspace_id')`, which is set per transaction by the API layer.

```sql
-- ── Tenancy & RBAC ─────────────────────────────────────────────
CREATE TABLE workspace (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  slug citext UNIQUE NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TYPE principal_kind AS ENUM ('human','agent','service');
CREATE TABLE principal (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  kind principal_kind NOT NULL,
  display_name text NOT NULL,
  external_ref text,                       -- e.g. 'antigravity:gemini', github login
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TYPE ws_role AS ENUM ('owner','admin','maintainer','agent','viewer');
CREATE TABLE membership (
  workspace_id uuid REFERENCES workspace(id) ON DELETE CASCADE,
  principal_id uuid REFERENCES principal(id) ON DELETE CASCADE,
  role ws_role NOT NULL,
  PRIMARY KEY (workspace_id, principal_id)
);

CREATE TABLE repo (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES workspace(id),
  name text NOT NULL,
  storage_node text NOT NULL,              -- shard routing (v2)
  upstream_github text,                    -- 'owner/name'
  UNIQUE (workspace_id, name)
);

CREATE TABLE api_token (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  principal_id uuid NOT NULL REFERENCES principal(id),
  workspace_id uuid NOT NULL REFERENCES workspace(id),
  hash bytea NOT NULL UNIQUE,              -- argon2id/sha256 of token; never store plaintext
  scopes text[] NOT NULL,                  -- 'git:read','git:write','mcp:lease',...
  expires_at timestamptz,
  revoked_at timestamptz
);

-- ── Append-only event store ────────────────────────────────────
CREATE TABLE event (
  workspace_id uuid NOT NULL,
  seq bigint GENERATED ALWAYS AS IDENTITY,
  stream text NOT NULL,                    -- 'repo:<id>', 'task:<id>', 'entity:<key>'
  stream_version int NOT NULL,             -- optimistic concurrency per stream
  type text NOT NULL,                      -- 'git.ref.updated','merge.conflict',...
  actor_id uuid NOT NULL,
  payload jsonb NOT NULL,
  causation_id uuid, correlation_id uuid,
  occurred_at timestamptz NOT NULL DEFAULT now(),
  prev_hash bytea, hash bytea NOT NULL,    -- per-stream hash chain (tamper evidence)
  PRIMARY KEY (workspace_id, seq, occurred_at),
  UNIQUE (workspace_id, stream, stream_version, occurred_at)
) PARTITION BY RANGE (occurred_at);         -- monthly partitions via pg_partman

CREATE FUNCTION forbid_mutation() RETURNS trigger LANGUAGE plpgsql AS
$$ BEGIN RAISE EXCEPTION 'event store is append-only'; END $$;
CREATE TRIGGER event_no_update BEFORE UPDATE OR DELETE ON event
  FOR EACH ROW EXECUTE FUNCTION forbid_mutation();
REVOKE UPDATE, DELETE, TRUNCATE ON event FROM tandem_app;

-- Outbox cursor consumed by Antigravity's broker (at-least-once; consumers idempotent on seq)
CREATE TABLE event_cursor (
  consumer text PRIMARY KEY,
  last_seq bigint NOT NULL
);

-- ── Entity lease registry ──────────────────────────────────────
CREATE TABLE entity_lease (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL,
  repo_id uuid NOT NULL REFERENCES repo(id),
  entity_key text NOT NULL,                -- 'ts:src/a.ts#class:Foo/method:bar'
  holder_id uuid NOT NULL REFERENCES principal(id),
  task_id uuid,
  mode text NOT NULL CHECK (mode IN ('exclusive','shared')),
  fencing_token bigint NOT NULL,           -- monotonic per (repo, entity_key)
  acquired_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  released_at timestamptz,
  base_commit text NOT NULL                -- commit the holder read the entity at
);
-- At most one live exclusive lease per entity. Liveness is checked at claim time
-- (expires_at > now()) under a per-entity advisory lock, so correctness never depends on the reaper.
CREATE UNIQUE INDEX one_live_exclusive
  ON entity_lease (repo_id, entity_key)
  WHERE released_at IS NULL AND mode = 'exclusive';
CREATE INDEX lease_expiry ON entity_lease (expires_at) WHERE released_at IS NULL;

CREATE TABLE entity_fence (
  repo_id uuid, entity_key text, last_token bigint NOT NULL,
  PRIMARY KEY (repo_id, entity_key)
);
```

### 5.1 WebAuthn & CLI authentication (rev. 3 addendum)

Humans authenticate with passkeys only. Agents and services never use WebAuthn; they hold `api_token`s that a human mints for them.

**Relying Party.** RP ID and origin are per environment, so passkeys never cross environments:

| Env | RP ID | Origin |
|---|---|---|
| prod | `tandem.ethiccode.in` | `https://tandem.ethiccode.in` |
| staging | `tandem-staging.ethiccode.in` | `https://tandem-staging.ethiccode.in` |
| local | `localhost` | `http://localhost:8787` |

Settings:
- `userVerification: "required"`, so Touch ID, Windows Hello and FIDO2 PINs are always checked.
- `residentKey: "required"`, so login works without typing a username.
- `attestation: "none"`. The AAGUID is stored for display, not trusted.
- Implemented in `apps/web` route handlers with `@simplewebauthn/server`.
- `/api/auth/*` is already routed to web by the edge's `location /`. No Nginx change is needed.

**Endpoints:**
- `POST /api/auth/webauthn/register/options` and `.../register/verify`. Adding a credential to an existing principal requires a live session. First-ever registration requires a one-time invite code issued by a workspace owner.
- `POST /api/auth/webauthn/login/options` and `.../login/verify`. On success, the server sets an HttpOnly, `Secure`, `SameSite=Lax` web session cookie.

**Schema additions:**
```sql
CREATE TABLE webauthn_credential (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  principal_id uuid NOT NULL REFERENCES principal(id) ON DELETE CASCADE,
  credential_id bytea NOT NULL UNIQUE,     -- raw ID; base64url only at the API edge
  public_key bytea NOT NULL,               -- COSE_Key
  sign_count bigint NOT NULL DEFAULT 0,
  transports text[] NOT NULL DEFAULT '{}', -- 'internal','hybrid','usb','nfc','ble'
  aaguid uuid,
  backup_eligible boolean NOT NULL,        -- BE flag: synced passkey
  backup_state boolean NOT NULL,           -- BS flag
  nickname text,
  created_at timestamptz NOT NULL DEFAULT now(),
  last_used_at timestamptz
);
-- principal.kind must be 'human': enforced in the verify handler and by a trigger.

CREATE TABLE webauthn_challenge (          -- single-use, 5 min TTL
  challenge bytea PRIMARY KEY,
  principal_id uuid REFERENCES principal(id),
  purpose text NOT NULL CHECK (purpose IN ('register','login')),
  expires_at timestamptz NOT NULL
);

CREATE TABLE cli_auth_request (            -- one row per `tandem login`
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  code_hash bytea UNIQUE,                  -- set after assertion; sha256 of one-time code
  code_challenge text NOT NULL,            -- PKCE S256 from the CLI
  state text NOT NULL,
  redirect_port int NOT NULL CHECK (redirect_port BETWEEN 1024 AND 65535),
  principal_id uuid REFERENCES principal(id),
  workspace_id uuid REFERENCES workspace(id),
  requested_scopes text[] NOT NULL,
  expires_at timestamptz NOT NULL,         -- 60 s after code issue
  consumed_at timestamptz
);
```
Sign-count rule: synced passkeys always report `0`, so `0 → 0` is accepted. Any other non-increasing counter is treated as a possible cloned authenticator. The login is rejected and a `security.credential_counter_regressed` event is emitted.

**CLI login flow (`/cli/auth`).** This changes one point of the addendum. The addendum asked to redirect with `?token=<jwt>`. Instead, the redirect carries a **one-time code**, and the CLI exchanges it with PKCE (RFC 8252, OAuth for native apps):

1. `tandem login` starts a loopback listener on `127.0.0.1:<random port>`. It generates `state` and a PKCE `code_verifier`, then opens `https://tandem.ethiccode.in/cli/auth?port=…&state=…&code_challenge=…&scopes=…`.
2. `/cli/auth` is a minimal Cinnabar page: a `card`, a primary `button` labelled "Continue with passkey", and the requested scopes and workspace shown in plain words. It runs a WebAuthn assertion. It shows a confirmation step if the user already had a session, so a drive-by link can't silently mint CLI tokens.
3. After verification, the server stores `code_hash` and redirects to `http://127.0.0.1:<port>/callback?code=<one-time>&state=<state>`. The redirect host is always the literal `127.0.0.1`, never taken from the request.
4. The CLI checks `state` and sends `POST /api/auth/cli/token { code, code_verifier }`. The server checks the S256 match, the 60 s expiry and single use, then returns the session token in the **response body**.

Why not put the token in the URL: URLs end up in browser history, sync, crash reports and extension logs. A one-time code that's useless without the verifier keeps the long-lived credential out of all of them.

**CLI session token.** It's an **opaque** token (`tdm_cli_<32 random bytes, base64url>`), not a JWT. Long-lived bearer credentials need instant revocation, and an opaque token that is looked up on every request gets that for free. A JWT can't be revoked before it expires without a denylist.

**Integration with `api_token` and RBAC.** `api_token` (§5) is extended, not duplicated:
```sql
ALTER TABLE api_token
  ADD COLUMN kind text NOT NULL DEFAULT 'pat'
    CHECK (kind IN ('pat','cli_session','agent','service')),
  ADD COLUMN issued_via_credential uuid REFERENCES webauthn_credential(id) ON DELETE CASCADE,
  ADD COLUMN device_label text,            -- e.g. 'tandem-cli on mbp-14'
  ADD COLUMN last_used_at timestamptz,
  ADD COLUMN idle_expires_after interval,  -- cli_session: 30 days sliding
  ADD COLUMN created_by uuid REFERENCES principal(id);  -- issuing human for agent tokens
```
- `cli_session` tokens have a 90-day absolute expiry and a 30-day idle expiry. Deleting the passkey that issued them cascades and revokes them.
- **Effective permission = token scopes ∩ the principal's current `membership.role` permissions** for the workspace, checked on every request. Downgrading a role takes effect immediately, without re-issuing tokens.
- Scopes requested by the CLI are capped at the role's maximum. A `viewer` can't mint `git:write`.
- **Agent delegation:** `tandem agent token create` (from a CLI session) mints a `kind='agent'` token for an agent principal. Its scopes are capped by the issuing human's own permissions. A `created_by` column on `api_token` records the issuer, and the issuance is written as an `auth.token_issued` event.
- git-http, mcp and events-gw replace the Phase 0 `TANDEM_BOOTSTRAP_TOKEN` with this lookup in Phase 2. Tokens stay hashed at rest, and the hash is SHA-256, which is fine for 256-bit random tokens.

**Claim algorithm** (all inside one transaction):
1. `pg_advisory_xact_lock(hashtext(repo_id||entity_key))`
2. Mark expired rows `released_at = expires_at`.
3. Check for conflicting live rows.
4. Increment `entity_fence`.
5. Insert the lease.
6. Append an `entity.claimed` event.

The reaper only tidies up and emits `entity.lease_expired`. Correctness never depends on it running.

---

## 6. AST semantic merge engine

### 6.1 Pipeline
```
base, ours, theirs (blobs)
   │ parse (tree-sitter-typescript / tsx / python), reject if ERROR nodes in any input → fallback
   ▼
entity extraction  →  Entity{ key, kind, span, header_span, body_span, leading_trivia, children[] }
   ▼
3-way match by key (+ rename detection)
   ▼
per-entity decision table (6.3) ──► recurse into class bodies
   ▼
splice: rebuild file from ours' byte layout, inserting/replacing spans (never pretty-print)
   ▼
re-parse result → must be ERROR-free → else downgrade to conflict
   ▼
emit merge.resolved / merge.conflict events; enqueue sandbox typecheck+tests
```

### 6.2 Entity identity
Keys are path-qualified:
- TS: `ts:<file>#<kind>:<name>[/<kind>:<name>]`
- Python: `py:<file>#<kind>:<name>[/<kind>:<name>]`

Entities extracted:

| Language | Entities |
|---|---|
| TypeScript | import decl, export clause, function, class (+ methods/properties), interface, type alias, enum, top-level `const/let` (named by binding), namespace |
| Python | import / from-import, `def` / `async def`, `class` (+ methods), top-level assignment (by target), `if __name__ == "__main__"` block |

How edge cases get keys:
- **TS overloads:** a key covers the overload group, including the implementation.
- **Anonymous default exports:** `default`.
- **Statements that aren't entities:** grouped into positional "glue" regions between entities, merged by line diff.
- **Rename detection:** an entity deleted on one side and added on the other, with matching kind and body similarity ≥ 0.8 (token Jaccard), counts as a rename and is treated as a modification.

### 6.3 Decision table (per entity, B/O/T = base/ours/theirs)

| B | O | T | Result |
|---|---|---|---|
| – | + | – | add O |
| – | – | + | add T |
| – | + | + | identical → add once; differ → **conflict `add/add`** |
| = | ≠ | = | take O |
| = | = | ≠ | take T |
| = | ≠ | ≠ | O==T → take; else recurse if container (class), else line-level 3-way merge inside the body span (`git merge-file` semantics); any hunk conflict → **conflict `modify/modify`** with hunks |
| x | – | = | delete |
| x | – | ≠ | **conflict `delete/modify`** |

Where new entities go:
- After the nearest preceding sibling that exists in the result (anchor-based).
- If both sides add at the same anchor, ours goes first, then theirs.
- The order is deterministic, so merging (O,T) and merging (T,O) give the same set of entities.

### 6.4 Imports and decorators: careful about "unordered"
The brief calls these "unordered", but that is **not safe in general**:

- **Python decorators are order-sensitive.** `@app.route` above `@login_required` behaves differently from the reverse. The rule is set union **only when both sides kept the base order** and only appended or removed items. A reorder, or two insertions at the same position, is a **conflict `decorator_order`**.
- **Python imports:**
  - `from __future__` stays first.
  - Imports can run side-effect code, so relative order of existing imports is kept.
  - New imports are unioned. Names inside `from x import a, b` are merged as a set.
  - Duplicates are removed by normalized form.
- **TS imports:**
  - Named specifiers within the same module specifier are merged as a set: `import {a} from 'x'` + `import {b} from 'x'` → `{a, b}`.
  - Bare side-effect imports (`import './polyfill'`) keep their position and are never reordered.
  - `import type` stays separate from value imports.
- **TS decorators:** same order-preserving rule as Python.
- **Class members:** source order is kept. In TS, field initialization order is observable, so it isn't treated as a set.

### 6.5 Conflict events (structured, for agents)
```json
{ "type": "merge.conflict",
  "repo_id": "…", "base": "<sha>", "ours": "<sha>", "theirs": "<sha>",
  "file": "src/a.ts", "entity_key": "ts:src/a.ts#class:Foo/method:bar",
  "kind": "modify/modify | add/add | delete/modify | decorator_order | parse_error",
  "hunks": [{ "base": "…", "ours": "…", "theirs": "…", "range_ours": [120, 188] }],
  "holders": { "ours": "agent:…", "theirs": "agent:…" },
  "lease": { "holder": "agent:…", "fencing_token": 42 } }
```
How Antigravity's CNP loop uses these:
- It can re-auction a conflict as a resolution task.
- The lease holder at the time of conflict gets right of first refusal.

### 6.6 Advisory lease protocol over MCP
Tools exposed at `/mcp/`:

| Tool | Input | Output |
|---|---|---|
| `tandem_claim_entity` | `repo, entity_keys[] \| {file, symbol}, mode, ttl_s (≤900), task_id, base_commit` | `granted[] {key, fencing_token, expires_at}`, `denied[] {key, holder, expires_at}` — partial grants allowed, all-or-nothing flag optional |
| `tandem_renew_lease` | `lease_ids[], ttl_s` | new `expires_at` |
| `tandem_release_entity` | `lease_ids[]` | ok |
| `tandem_list_leases` | `repo, file?` | live leases |
| `tandem_resolve_entities` | `repo, commit, file, range?` | entity keys at that location, so agents don't guess keys |

Protocol rules:
- **Fencing.** Pushes to `refs/tandem/agents/*` carry `Tandem-Fencing: <key>=<token>` as a git push option (`git push -o`). If an entity changed under a stale token, the push is still accepted, since leases are advisory. The merge is marked `lease_violation`, and the event lowers the agent's CNP reputation.
- **TTL.** Default 300s. Agents renew at TTL/2. Expiry emits an event, and Antigravity can re-auction the task.
- **Deadlocks.** Multi-entity claims are taken in sorted key order inside one transaction, so there is no lock-order deadlock.

### 6.7 Fallbacks and safety
- Unsupported language, a parse error in any input, or a file over 1 MB falls back to plain `git merge-file`.
- An auto-resolved result counts as merged **only after** the sandbox passes typecheck (`tsc --noEmit`, `pyright`) plus the affected tests.
- Every merge decision is logged with its rule ID, so the corpus can be replayed when rules change.

### 6.8 Lockfiles: never AST-merged (rev. 3)
- Lockfiles are classified by path: `pnpm-lock.yaml`, `package-lock.json`, `yarn.lock`, `bun.lock*`, `poetry.lock`, `uv.lock`, `Pipfile.lock`, `Cargo.lock`. The classification is also declared in the root `.gitattributes` as `merge=tandem-lockfile`.
- The merge engine **never** parses or merges them. It only merges the manifests (`package.json`, `pyproject.toml`, `Cargo.toml`) with the normal JSON/TOML rules.
- When manifests or lockfiles differ on both sides, the orchestrator does the following:
  1. It takes the lockfile from `ours` as the seed.
  2. It runs the matching tool in an `untrusted` sandbox with frozen registries:
     - `pnpm install --lockfile-only`
     - `uv lock` / `poetry lock --no-update`
     - `cargo generate-lockfile` or `cargo update -w`
  3. It commits the regenerated lockfile as a separate commit with the trailer `Tandem-Regenerated: lockfile`.
- If regeneration fails, the result is a `merge.conflict` with kind `lockfile_regen_failed`, and the tool's stderr is attached.

### 6.9 Migration collision gate (pre-merge verification, rev. 3)
This runs before any merge into an integrated branch, alongside the typecheck. Migration directories are configured per repo; the default is `migrations/**`, `**/alembic/versions/*.py`, and `prisma/migrations/**`.
- **Ordering collision:** both sides add migrations with the same sequence number or timestamp prefix. Example: two `0007_*.sql` files.
- **Head divergence:** two new Alembic revisions share one `down_revision`, which leaves multiple heads.
- **Edited history:** an already-integrated migration was modified on either side. The gate compares content hashes against an applied-migrations manifest in the event store.
- **Result:** it emits `merge.conflict` with kind `migration_collision` and blocks the merge. It never auto-renumbers, because migration order is a semantic decision. Agents may resolve it by renumbering or adding a merge revision, then re-submit.

---

## 7. Self-tracking bootstrap (dogfooding from commit zero)

1. **Genesis (manual, once):**
   - Create workspace `tandem` and repo `tandem-core.git` on the git-node.
   - Seed principals: owner (human), `claude`, `antigravity`.
   - Write a `system.genesis` event with the hash chain root.
2. **Commit zero:** this `docs/PLAN.md` plus the repo skeleton, pushed through Tandem's own `/git/`. That push emits the first `git.ref.updated`.
   - **Mandatory root `.gitattributes` (rev. 3).** Genesis writes `* text=auto eol=lf` together with the lockfile `merge=` rules (§6.8). The `pre-receive` hook rejects any push to an integrated ref where:
     - the root `.gitattributes` is missing,
     - it lacks `* text=auto eol=lf`, or
     - text blobs contain CRLF.

     LF everywhere keeps Tree-sitter byte offsets stable across agents running on different OSes.
3. **Pre-Tandem gap:** until Phase 2 is live, events go to an append-only JSONL file (`.tandem/bootstrap-events.jsonl`, hash-chained) and are **imported** into Postgres with their original timestamps. The genesis chain stays unbroken.
4. **Ongoing:** all agent work goes through `refs/tandem/agents/*`, leases, and the merge engine. The milestones shown in the web UI are read from Tandem's own event store.
5. **Recovery path:** if Tandem breaks itself, a plain `git` mirror of `tandem-core` on GitHub, kept up to date by §8, gives a way back in. Break-glass is a direct push to GitHub, re-imported by inbound sync.

---

## 8. Bidirectional upstream sync engine (GitHub + GitLab)

### 8.0 Provider abstraction and customer tenancy
```ts
interface UpstreamProvider {
  mintCredential(link: UpstreamLink): Promise<ShortLivedToken>;   // never persisted
  pushBranch(link, ref, sha): Promise<void>;
  openOrUpdateChangeRequest(link, head, base, body): Promise<CRRef>; // PR or MR
  postStatus(link, sha, gateResults): Promise<void>;                 // Check Run / commit status
  verifyWebhook(headers, rawBody): boolean;
}
```
```sql
CREATE TABLE upstream_link (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES workspace(id),
  repo_id uuid NOT NULL REFERENCES repo(id),
  provider text NOT NULL CHECK (provider IN ('github','gitlab')),
  base_url text NOT NULL,                  -- https://api.github.com, https://gitlab.com, or self-managed
  remote_path text NOT NULL,               -- 'owner/name' | 'group/sub/project'
  credential_ref text NOT NULL,            -- secret-manager key; never the secret itself
  promote_policy text NOT NULL DEFAULT 'change_request'  -- 'change_request' | 'direct_ff' (opt-in)
);
```

Customer repositories:
- Each workspace installs or authorizes its own upstream, so Tandem never holds org-wide credentials.
- Sync jobs run with `tandem.workspace_id` set, so RLS covers them.
- `direct_ff` (fast-forward push to the default branch) is opt-in for each link and refused on protected branches.

| | GitHub | GitLab |
|---|---|---|
| Auth | GitHub App installation token (1 h) | Group/project access token, or OAuth app; self-managed supported |
| Change request | Pull request | Merge request |
| Gate results | Check Run | Commit status / external pipeline status |
| Webhook verify | `X-Hub-Signature-256` HMAC | `X-Gitlab-Token` shared secret, constant-time compare |

The sections below describe the GitHub specifics; GitLab maps one-to-one using the table above.

- **Auth:** GitHub App with these permissions:
  - `contents: write`
  - `pull_requests: write`
  - `checks: write`
  - `metadata: read`
  - webhooks: `push`, `pull_request`, `installation`

  The private key is in env/Fly secrets. Installation tokens (1-hour expiry) are minted on demand and never written to disk.
- **Outbound (promote):** a tag under `refs/tandem/milestones/<name>` that passes all gates moves through these states:
  1. The worker pushes branch `tandem/<milestone>` upstream.
  2. It opens or updates a PR.
  3. It posts a Check Run with the gate results.
  4. The PR is merged if the repo policy allows auto-merge. Otherwise it waits for a human.

  The worker never force-pushes to the upstream default branch.
- **Inbound:** on a `push` webhook:
  1. Verify the HMAC signature.
  2. Dedupe by delivery ID.
  3. `git fetch` into `refs/tandem/upstream/*`.
  4. Emit `upstream.updated`.
  5. The orchestrator schedules an AST merge of upstream into the integrated branch. Conflicts become normal `merge.conflict` events.
- **Loop prevention:** commits made by the worker carry a `Tandem-Origin: <event_seq>` trailer. Inbound pushes whose head already has a known origin are ignored.
- **Idempotency:** the outbound job key is `(milestone, target_sha)`. Retries use exponential backoff and respect GitHub rate limits (the `X-RateLimit-*` headers).

---

## 9. Interface contract with Antigravity (to agree on)

| Boundary | Owner | Contract |
|---|---|---|
| Event schema registry | Claude | JSON Schema per `type`, versioned in `packages/events`; changes are additive only |
| Outbox → broker | Claude → Antigravity | Ordered by `seq` per workspace, at-least-once delivery, consumers idempotent |
| `/api/events` WS gateway | Antigravity | Subscribe by stream glob. Auth uses the same tokens. Backpressure drops to resync-from-seq |
| CNP auction ↔ leases | Shared | Award ⇒ `tandem_claim_entity` by the winner. Lease expiry ⇒ re-auction |
| Worktree automation | Antigravity | Agents push only to `refs/tandem/agents/<self>/*` |
| Telemetry | Antigravity | High-frequency metrics go to a separate store, **not** the event table, to keep it lean |

---

## 10. Risks

| Risk | Mitigation |
|---|---|
| Single git-node is a SPOF | Snapshots, hourly bundles, documented restore RTO 30 min, and v2 sharding |
| Semantic merge yields valid-but-wrong code | Mandatory sandbox verification, conservative conflict rules (§6.4), and the replay corpus |
| Event table growth from agent-speed commits | Monthly partitions, telemetry kept out (§9), and cold partitions archived to R2 |
| Lease hoarding by agents | TTL cap of 900s, per-agent max live leases, and reputation penalties via CNP |
| Brand/licensing (D1) | Only fonts licensed for this use (Parkinsans: OFL; JetBrains Mono: OFL) |

---

## 11. Review status
1. ~~Decisions D1–D7~~: finalized in rev. 3.
2. ~~Postgres host~~: Neon.
3. ~~`chip` / `search-pill` specs~~: approved.
4. **Open:** Antigravity to confirm the §9 contract before Phase 2.
