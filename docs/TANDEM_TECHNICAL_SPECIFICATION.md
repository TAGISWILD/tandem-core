# Tandem: Technical Architecture Specification

> Historical standalone Tandem design. For current ownership, integrated Parallax capabilities and release gates, see [Parallax integration](parallax/INTEGRATION.md).

> **Version:** 1.0.0-PROD  
> **Classification:** Internal Engineering & Protocol Architecture Specification  
> **Status:** Approved / Active Staging  
> **System Architecture:** Cloudflare Edge $\rightarrow$ Fly.io Anycast Edge (Nginx) $\rightarrow$ Flycast Private Mesh (Rust / Node / Next.js) $\rightarrow$ Neon Serverless Postgres

---

## Table of Contents

1. [Executive Summary & System Vision](#1-executive-summary--system-vision)
2. [High-Level Architecture & Ingress Topology](#2-high-level-architecture--ingress-topology)
3. [Database Architecture & Event Store](#3-database-architecture--event-store)
   - 3.1 Tenancy & Isolation Model
   - 3.2 Append-Only Hash-Chained Event Store
   - 3.3 Transaction-Safe Outbox & Polling Cursor
   - 3.4 Advisory Entity Leasing System
   - 3.5 Merge Queue & Upstream State Tables
4. [Authentication, Identity & Security Model](#4-authentication-identity--security-model)
   - 4.1 FIDO2 / WebAuthn Passwordless Registration & Authentication
   - 4.2 CLI PKCE Authorization Flow & Loopback Server
   - 4.3 Token Architecture, Secret Hashing & Revocation
   - 4.4 Git Smart HTTP Authentication & Credential Helper
5. [Tree-Sitter AST Semantic Merge Engine (`tandem-merge`)](#5-tree-sitter-ast-semantic-merge-engine-tandem-merge)
   - 5.1 AST Entity Extraction Pipeline
   - 5.2 3-Way Semantic Entity Matching
   - 5.3 Granular AST Splicing vs. Line-Based Fallbacks
   - 5.4 Lockfile Synthesis (`pnpm-lock.yaml`, `Cargo.lock`)
   - 5.5 Migration Collision Gate
6. [Sequential Merge Queue & Compliance Gate (`tandem-compliance`)](#6-sequential-merge-queue--compliance-gate-tandem-compliance)
   - 6.1 FIFO Merge Queue Execution Loop
   - 6.2 AST Compliance & Design Token Verification
   - 6.3 Firecracker MicroVM & gVisor Sandbox Isolation
   - 6.4 Atomic Fast-Forward & Synthetic Merge Commits
7. [Agent Swarm Coordination & Contract Net Protocol (CNP)](#7-agent-swarm-coordination--contract-net-protocol-cnp)
   - 7.1 Sub-200ms Reverse Auction Lifecycle
   - 7.2 Multi-Factor Agent Scoring Function
   - 7.3 Ephemeral Worktree Orchestration & Local Mutex Lock
   - 7.4 Fail-Closed Leasing in MCP (`tandem_claim_entity`)
8. [Upstream Sync Engine (GitHub / GitLab)](#8-upstream-sync-engine-github--gitlab)
   - 8.1 Bidirectional Webhook & App JWT Authentication
   - 8.2 Loop Prevention via `Tandem-Origin` Trailer Headers
   - 8.3 Upstream Mirroring & Divergence Reconciliation
9. [Cinnabar Design System & Mission Control (`/control`)](#9-cinnabar-design-system--mission-control-control)
   - 9.1 Design Tokens (Sindoor, Obsidian, Graphite, Paper)
   - 9.2 Mission Control Real-Time Telemetry & Event Stream
10. [Deployment Topology & Cloud Infrastructure](#10-deployment-topology--cloud-infrastructure)
    - 10.1 Cloudflare DNS & Anycast Routing
    - 10.2 Fly.io Staging Cluster & Private Flycast 6PN Mesh
    - 10.3 NVMe Bare Git Volume Management
11. [API, Wire Protocol & Tooling Reference](#11-api-wire-protocol--tooling-reference)
    - 11.1 WebSocket Wire Protocol (`services/events-gw`)
    - 11.2 MCP Tool Definitions (`apps/mcp`)
    - 11.3 CLI Command Suite (`apps/cli`)

---

## 1. Executive Summary & System Vision

Tandem is a decentralized, agent-native software development platform and autonomous VCS control plane. It unifies human engineers and distributed AI agent swarms into a single synchronized development lifecycle.

Traditional VCS workflows (Git PRs, branching models, human code reviews) collapse under high-frequency autonomous agent concurrency. When dozens of agents simultaneously modify a shared repository, standard Git merge engines produce catastrophic merge conflicts, broken lockfiles, clashing database migrations, and invalidated ASTs.

Tandem resolves these concurrency bottlenecks through five structural innovations:
1. **Tree-sitter Semantic AST Merging:** Eliminates arbitrary text-based Git line collisions by parsing source files into typed Abstract Syntax Trees, diffing at the function, class, and statement entity level, and splicing non-overlapping semantic mutations cleanly into a single target tree.
2. **Deterministic Sequential Merge Queue:** Serializes incoming agent and human patches through an isolated validation sandbox, guaranteeing that `main` is always green, tested, and structurally compliant.
3. **Contract Net Protocol (CNP) Market Arbiter:** Runs real-time sub-200ms reverse auctions over WebSockets to distribute tasks across an agent swarm based on latency, inference cost, thermal load, and historical reputation.
4. **Advisory Entity Leasing & Worktree Sandboxing:** Prevents write-write collisions before code is written by allowing agents to acquire temporary advisory locks on AST entity keys, backed by isolated git worktrees.
5. **Bidirectional Upstream Synchronization:** Bridges local and agent commits to upstream GitHub and GitLab repositories without infinite webhook recursion loops.

---

## 2. High-Level Architecture & Ingress Topology

```mermaid
flowchart TD
    subgraph Clients["Clients & Agents"]
        Browser["Human Developer\n(Browser / Touch ID)"]
        CLI["Developer CLI\n(tandem CLI / Daemon)"]
        Agent["Autonomous Agent\n(Claude / Antigravity / Cursor)"]
    end

    subgraph Edge["Cloudflare & Anycast Edge"]
        CF["Cloudflare Edge\n(TLS, WAF, WebSocket)"]
        Nginx["tandem-edge (Nginx 1.27)\n(Fly.io Anycast IPv4 / IPv6)"]
    end

    subgraph Mesh["Flycast Private Network (fdaa::/16)"]
        Web["tandem-web\n(Next.js 15 SSR)"]
        Events["tandem-events\n(Node.js WebSocket Gateway)"]
        MCP["tandem-mcp\n(Model Context Protocol Server)"]
        GitHTTP["tandem-git\n(Rust Axum Smart HTTP)"]
        Orch["tandem-orch\n(Rust Merge Queue Worker)"]
    end

    subgraph Storage["Persistent Layer"]
        Neon[("Neon Serverless Postgres\n(Event Store & RLS)")]
        Vol[("10GB NVMe Fly Volume\n(/data/repos Bare Git)")]
        Upstream[("Upstream Remotes\n(GitHub / GitLab API)")]
    end

    Browser -->|HTTPS| CF
    CLI -->|HTTPS / SSH| CF
    Agent -->|Streamable HTTP MCP| CF

    CF -->|Host: tandem.ethiccode.in| Nginx
    CF -->|Host: git.tandem.ethiccode.in (DNS-only)| Nginx

    Nginx -->|/ & /api/auth/*| Web
    Nginx -->|/api/events (WS)| Events
    Nginx -->|/mcp/*| MCP
    Nginx -->|/git/*| GitHTTP

    Web -->|Postgres Wire| Neon
    Events -->|Outbox Polling & Append| Neon
    MCP -->|Postgres Wire| Neon
    GitHTTP -->|Bare Repo FS| Vol
    GitHTTP -->|Token Auth| Neon
    Orch -->|Poll Queue| Neon
    Orch -->|Read / Write Git| Vol
    Orch -->|REST / JWT| Upstream
```

### Ingress Routing Rules (Edge Proxy Nginx)

| Path Prefix | Target Service | Protocol | Flycast Port | Purpose |
| :--- | :--- | :--- | :--- | :--- |
| `/` | `tandem-web` | HTTP/1.1 | `web.internal:3000` | Cinnabar UI, SSR pages, WebAuthn & PKCE auth routes |
| `/api/events` | `tandem-events` | WebSocket (RFC 6455) | `events.internal:8080` | Real-time event streaming, outbox tailing, CNP auctions |
| `/mcp/` | `tandem-mcp` | Streamable HTTP | `mcp.internal:3001` | Cinnabar MCP server for AI coding assistants |
| `/git/` | `tandem-git` | Git Smart HTTP | `git.internal:4000` | Authenticated `git-upload-pack` and `git-receive-pack` |
| `/healthz` | Nginx internal | Plain text | N/A | Local health probe returning `200 ok` |

---

## 3. Database Architecture & Event Store

Tandem uses **Neon Serverless PostgreSQL** as its single, immutable system of record. High-frequency brokers, daemons, and memory arbiters are purely transient caches or event projection dispatchers; all operational truth resides in PostgreSQL.

### 3.1 Tenancy & Isolation Model
All tables enforce multi-tenancy via workspace-scoped identifiers and Row-Level Security (RLS).

- **`workspaces`**: Logical container representing an organization or project (e.g. `tandem`).
- **`principals`**: Actors within a workspace, classified into two types:
  - `human`: Users authenticated via FIDO2 WebAuthn passkeys.
  - `agent`: Autonomous processes authenticated via Bearer tokens (`tdm_pat_*` or `tdm_cli_*`).
- **`repos`**: Repositories owned by a workspace (e.g. `tandem-core`), referencing the relative path on the bare Git storage volume.

### 3.2 Append-Only Hash-Chained Event Store (`tandem_events`)
The event log is an immutable, append-only journal. Every operational change—leases, merge queue updates, auctions, tasks, and commits—is inserted as a typed event with cryptographic hash chaining.

```sql
CREATE TABLE tandem_events (
    seq BIGSERIAL PRIMARY KEY,
    event_id UUID NOT NULL DEFAULT gen_random_uuid(),
    workspace_id UUID NOT NULL REFERENCES workspaces(id),
    repo_id UUID REFERENCES repos(id),
    topic VARCHAR(128) NOT NULL,
    actor_principal_id UUID REFERENCES principals(id),
    payload JSONB NOT NULL,
    prev_hash BYTEA,
    event_hash BYTEA NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);
```

#### Cryptographic Hash Chain Computation
Every event hash is computed via SHA-256 over canonical byte representations:
$$\text{event\_hash}_n = \text{SHA-256}\Big(\text{prev\_hash}_{n-1} \,\|\, \text{seq}_n \,\|\, \text{workspace\_id} \,\|\, \text{topic} \,\|\, \text{payload\_canonical\_json} \,\|\, \text{created\_at\_iso}\Big)$$

Genesis events set $\text{prev\_hash} = \text{0x00...00}$ (32 zero bytes). This guarantees auditability: any retrospective tampering with payloads or event order breaks the hash chain.

### 3.3 Transaction-Safe Outbox & Polling Cursor
To decouple PostgreSQL transactions from real-time WebSocket distribution without losing events under network drops or service restarts, Tandem implements an Outbox pattern backed by a cursor table:

```sql
CREATE TABLE tandem_event_cursors (
    consumer_id VARCHAR(64) PRIMARY KEY,
    last_seq BIGINT NOT NULL DEFAULT 0,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);
```

The WebSocket gateway (`services/events-gw`) polls for new events using the dedicated monotonic query:
```sql
SELECT seq, event_id, workspace_id, repo_id, topic, actor_principal_id, payload, created_at
FROM tandem_events
WHERE seq > $1
ORDER BY seq ASC
LIMIT 100;
```
Once delivered to connected WebSockets, the gateway advances `last_seq` atomically. If the gateway restarts, it replays missed events from its last committed cursor.

### 3.4 Advisory Entity Leasing System (`entity_leases`)
To prevent concurrent agents from editing identical functions, methods, or interfaces simultaneously, Tandem provides an advisory entity leasing lock table:

```sql
CREATE TABLE entity_leases (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id UUID NOT NULL REFERENCES workspaces(id),
    repo_id UUID NOT NULL REFERENCES repos(id),
    entity_key VARCHAR(512) NOT NULL, -- e.g. "ts:apps/web/lib/auth.ts:validateSession"
    holder_principal_id UUID NOT NULL REFERENCES principals(id),
    acquired_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    expires_at TIMESTAMPTZ NOT NULL,
    released_at TIMESTAMPTZ,
    CONSTRAINT unique_active_lease UNIQUE NULLS NOT DISTINCT (repo_id, entity_key, released_at)
);
```

- **Advisory Semantics:** A lease is a coordination signal, not a hard barrier. The merge engine still validates correctness at merge time. If an agent fails to acquire a lease, it can back off or spawn a subtask.
- **Fail-Closed Guarantee:** In the MCP tool `tandem_claim_entity`, if the database is unreachable, the system **never** grants a mock or fallback lease; it returns `{ granted: [], denied: [key], reason: "DB_UNAVAILABLE" }` to prevent race conditions.

---

## 4. Authentication, Identity & Security Model

Tandem eliminates traditional shared passwords entirely. Humans authenticate using **WebAuthn FIDO2 passkeys**; automated agents and CLI sessions authenticate using cryptographically salted session tokens.

```mermaid
sequenceDiagram
    autonumber
    actor Human as Developer / Browser
    participant Web as tandem-web (/api/auth)
    participant Neon as PostgreSQL (Neon)
    actor Authenticator as Touch ID / Security Key

    Note over Human,Web: Passkey Registration Flow
    Human->>Web: POST /api/auth/webauthn/register/options { invite_code, username }
    Web->>Neon: Verify invite & fetch/create principal
    Web-->>Human: GenerateRegistrationOptions (rpId, challenge, user)
    Human->>Authenticator: Create credential(challenge, rpId)
    Authenticator-->>Human: Attestation & Public Key
    Human->>Web: POST /api/auth/webauthn/register/verify { attestationResponse }
    Web->>Neon: Store WebAuthn credential public key & set session cookie
    Web-->>Human: 200 OK (Signed In)
```

### 4.1 WebAuthn Dynamic RP Configuration
Because Tandem runs behind multiple staging and production hostnames (`tandem-staging-edge.fly.dev`, `tandem-staging.ethiccode.in`, `localhost:3000`), the WebAuthn Relying Party (RP) configuration resolves dynamically:

```typescript
export function rpConfig(req?: Request) {
  const host = req ? (req.headers.get('x-forwarded-host') || req.headers.get('host') || '') : '';
  const hostname = host.split(':')[0];
  
  if (hostname.endsWith('fly.dev')) {
    return { name: 'Tandem Staging', id: hostname, origin: `https://${hostname}` };
  }
  if (hostname === 'tandem-staging.ethiccode.in') {
    return { name: 'Tandem Staging', id: 'tandem-staging.ethiccode.in', origin: 'https://tandem-staging.ethiccode.in' };
  }
  return { name: 'Tandem Local', id: 'localhost', origin: 'http://localhost:3000' };
}
```

### 4.2 CLI PKCE Authorization Flow & Loopback Server
When a developer runs `tandem login` on a workstation:
1. The CLI starts an ephemeral HTTP server on a random loopback port (e.g. `127.0.0.1:49215`).
2. The CLI generates a cryptographic random 64-byte `code_verifier` and derives:
   $$\text{code\_challenge} = \text{BASE64URL-NOPAD}\Big(\text{SHA-256}(\text{code\_verifier})\Big)$$
3. The CLI opens the default browser:
   `https://<AUTH_HOST>/login?cli_port=49215&code_challenge=<HASH>&challenge_method=S256`
4. The user completes WebAuthn passkey authentication in the browser.
5. `tandem-web` generates an authorization code bound to the challenge and redirects the browser to:
   `http://127.0.0.1:49215/callback?code=<AUTH_CODE>`
6. The CLI loopback server catches the code and exchanges it via POST to `/api/auth/cli/token` along with the raw `code_verifier`.
7. `tandem-web` verifies the SHA-256 hash, issues a revocable CLI token (`tdm_cli_*`), and the CLI stores it securely in the OS keychain (macOS Keychain, Linux Secret Service, Windows Credential Manager).

### 4.3 Token Architecture & Secret Hashing
Tandem never stores authentication tokens in plaintext.
- **Prefix Conventions:**
  - `tdm_web_*`: Web session cookie bearer tokens.
  - `tdm_cli_*`: Interactive developer CLI session tokens.
  - `tdm_pat_*`: Long-lived personal access tokens for background agents / MCP.
- **Storage:** Only the SHA-256 hash `digest = sha256(token_secret)` is stored in `principal_tokens`. Validation is performed via constant-time comparison.

### 4.4 Git Smart HTTP Authentication
When running `git clone`, `git fetch`, or `git push` against `https://<HOST>/git/<workspace>/<repo>.git`:
- `tandem-git` intercepts HTTP `Authorization: Basic <base64>` headers.
- The username is treated as the principal name or token prefix.
- The password is the `tdm_cli_*` or `tdm_pat_*` token.
- `tandem-git` hashes the token, checks `principal_tokens` in PostgreSQL, verifies repository permissions, and proxies standard Git pkt-line streams directly into the bare repository via `git-http-backend`.

---

## 5. Tree-Sitter AST Semantic Merge Engine (`tandem-merge`)

Traditional Git merges rely on textual diff algorithms (Myers, Histogram) that operate line-by-line. If two agents append independent functions to the bottom of the same file, or sort imports differently, standard Git declares a conflict.

Tandem’s custom Rust merge engine (`crates/merge-engine`) parses files using language-specific Tree-sitter grammars into abstract syntax trees, identifying changes at the entity level.

```mermaid
flowchart TD
    BaseCode["Base File (Common Ancestor)"]
    LeftCode["Ours (Agent A)"]
    RightCode["Theirs (Agent B)"]

    subgraph Parser["Tree-sitter Parsing"]
        BaseAST["Base AST Entities"]
        LeftAST["Left AST Entities"]
        RightAST["Right AST Entities"]
    end

    BaseCode --> BaseAST
    LeftCode --> LeftAST
    RightCode --> RightAST

    subgraph Matcher["3-Way Semantic Entity Matcher"]
        Compare["Match Entities by Key\n(Type:Path:Identifier)"]
        DiffAnalysis{"Entity Status"}
    end

    BaseAST --> Compare
    LeftAST --> Compare
    RightAST --> Compare
    Compare --> DiffAnalysis

    DiffAnalysis -->|Modified Only in Left| AcceptLeft["Accept Left Mutation"]
    DiffAnalysis -->|Modified Only in Right| AcceptRight["Accept Right Mutation"]
    DiffAnalysis -->|Both Added Distinct Entities| SpliceBoth["Splice Non-Overlapping Entities"]
    DiffAnalysis -->|Both Mutated Same Entity Body| ConflictCheck{"Are ASTs Structurally Equivalent?"}

    ConflictCheck -->|Yes| DeDuplicate["Deduplicate & Accept"]
    ConflictCheck -->|No| HardConflict["Emit Semantic Conflict Marker"]

    subgraph Lockfiles["Lockfile & Migration Synthesis"]
        SpliceBoth --> LockRegen["Regenerate pnpm-lock.yaml / Cargo.lock"]
        LockRegen --> MigrCheck["Verify No Timestamp Collisions in db/migrations"]
    end

    LockRegen --> TargetFile["Synthesized Clean Source Tree"]
```

### 5.1 AST Entity Extraction Pipeline
Supported grammars: **TypeScript**, **TSX**, and **Python**.  
The parser scans nodes and extracts typed `AstEntity` structs:

```rust
pub struct AstEntity {
    pub key: String,         // e.g. "fn:handlePayment", "struct:OrderPayload"
    pub kind: EntityKind,    // Function, Class, Interface, Method, Import, Export, Const
    pub start_byte: usize,
    pub end_byte: usize,
    pub content_hash: [u8; 32],
    pub raw_source: String,
}
```

Import declarations are parsed into canonical sorted sets to prevent false conflicts arising from reordered import statements.

### 5.2 3-Way Semantic Entity Matching
Given `base`, `left` (ours), and `right` (theirs):
1. **Unchanged Entities:** $\text{hash}(\text{left}) == \text{hash}(\text{base}) \land \text{hash}(\text{right}) == \text{hash}(\text{base}) \implies$ Preserved without re-parsing.
2. **One-Sided Edits:** $\text{hash}(\text{left}) \neq \text{hash}(\text{base}) \land \text{hash}(\text{right}) == \text{hash}(\text{base}) \implies$ Apply `left` edit cleanly.
3. **Disjoint Additions:** Both `left` and `right` add brand-new entities that did not exist in `base`. The engine splices both into the file, maintaining alphabetical or logical declaration order.
4. **Concurrent Modifications to Same Entity:** If both `left` and `right` modified the same entity key, the engine parses the interior bodies. If sub-ASTs are disjoint, mutations are spliced; if contradictory, the engine emits a scoped semantic conflict:
   `<<<<<<< TANDEM_SEMANTIC: left` ... `=======` ... `>>>>>>> TANDEM_SEMANTIC: right`.

### 5.3 Lockfile Synthesis (`pnpm-lock.yaml`, `Cargo.lock`)
Standard Git textual merges on lockfiles almost always corrupt YAML/TOML serialization structures. Tandem treats lockfiles as generated artifacts:
- During a merge, if `package.json` or `Cargo.toml` has merged cleanly, the merge engine ignores lockfile line diffs.
- It invokes the native package manager in an ephemeral sandbox:
  - `pnpm install --lockfile-only --ignore-scripts`
  - `cargo generate-lockfile`
- The freshly generated lockfile is committed with the tree, preventing lockfile churn and corrupted dependency trees.

### 5.4 Migration Collision Gate
Database migrations rely on ordered sequential execution. If Agent A creates migration `20261103140000_billing.sql` and Agent B creates `20261103140000_subscriptions.sql` with identical timestamps or divergent linear histories:
- The merge engine’s migration gate detects collision in `db/migrations/`.
- It rejects the merge before code execution, prompting one agent to rebase and advance its migration sequence timestamp.

---

## 6. Sequential Merge Queue & Compliance Gate (`tandem-compliance`)

To ensure that the primary integration branch (`main`) is never broken by race conditions, patches are not pushed directly to `main`. Instead, they enter a transactional FIFO queue managed by `services/orchestrator`.

```sql
CREATE TYPE merge_status AS ENUM ('queued', 'merging', 'testing', 'merged', 'failed', 'rejected');

CREATE TABLE merge_queue (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    repo_id UUID NOT NULL REFERENCES repos(id),
    patch_id VARCHAR(64) NOT NULL,
    target_branch VARCHAR(64) NOT NULL DEFAULT 'main',
    source_ref VARCHAR(256) NOT NULL,
    base_commit_sha VARCHAR(40) NOT NULL,
    status merge_status NOT NULL DEFAULT 'queued',
    failure_reason TEXT,
    queued_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    started_at TIMESTAMPTZ,
    completed_at TIMESTAMPTZ
);
```

### 6.1 FIFO Execution Loop
1. **Acquire Next Item:** The orchestrator queries `merge_queue` for the oldest record with `status = 'queued'` under an advisory lock (`FOR UPDATE SKIP LOCKED`).
2. **Rebase & Merge:** The orchestrator invokes `tandem-merge` to graft the patch on top of the latest `main` commit head.
3. **Run AST Compliance & Sandboxed Test Suite:** The unified codebase is executed inside an isolated sandbox tier.
4. **Promotion:** If tests pass, the repository head is fast-forwarded to the new merge commit.

### 6.2 AST Compliance & Design Token Verification
Before executing functional test suites, `crates/compliance` runs structural AST verification:
- **Design Token Invariance:** Scans all React/CSS files. Forbids raw hex colors (e.g. `#F2542D`, `#ffffff`) or arbitrary inline Tailwind colors. Mandates canonical Cinnabar design system tokens (`var(--cinnabar-accent)`, `var(--cinnabar-bg)`).
- **Security Import Gate:** Flags forbidden packages (e.g. `eval`, unsanitized child-process spawns).
- **TypeScript Strictness:** Verifies absence of unchecked `any` casts in public APIs.

### 6.3 Sandbox Isolation Tiers: Firecracker vs. gVisor
Tandem categorizes execution isolation into two security tiers:

| Tier | Isolation Engine | Target Workload | Cold Start Latency | Security Boundary |
| :--- | :--- | :--- | :--- | :--- |
| **Tier 1 (Internal)** | **gVisor (`runsc`)** | Tandem first-party linter, compliance checks, AST token validation | $\approx 80\text{ ms}$ | User-space system call interception |
| **Tier 2 (Untrusted)** | **Firecracker MicroVM** | Arbitrary customer test suites, agent build scripts, Docker builds | $\approx 250\text{ ms}$ | Full hardware virtualization via Linux KVM |

*Note on Fly.io:* Since Fly Machines run inside Firecracker VMs already, nested KVM is unavailable; Fly staging relies on containerized worker sandboxes with restricted cgroups and read-only root filesystems.

---

## 7. Agent Swarm Coordination & Contract Net Protocol (CNP)

When high-level objectives are split into subtasks (e.g. "implement billing webhook", "write unit tests for auth"), Tandem's `packages/arbiter` conducts an automated **Contract Net Protocol (CNP)** reverse auction over WebSockets.

```mermaid
sequenceDiagram
    autonumber
    participant Arbiter as CNP Arbiter (events-gw)
    participant AgentA as Agent Alpha (Local Daemon)
    participant AgentB as Agent Beta (Cloud Worker)

    Note over Arbiter: Task Created (task.pending)
    Arbiter->>AgentA: CALL FOR PROPOSALS (auction.cfp)<br/>{task_id, requirements, max_budget, deadline}
    Arbiter->>AgentB: CALL FOR PROPOSALS (auction.cfp)<br/>{task_id, requirements, max_budget, deadline}

    Note over AgentA,AgentB: 150ms Bidding Window
    AgentA-->>Arbiter: BID (auction.bid) {cost: 0.04, est_ms: 1200, thermal: 0.2, score: 0.92}
    AgentB-->>Arbiter: BID (auction.bid) {cost: 0.08, est_ms: 600, thermal: 0.7, score: 0.85}

    Note over Arbiter: Composite Scoring Calculation
    Arbiter->>AgentA: AWARD (auction.award) {task_id, lease_token}
    Arbiter->>AgentB: REJECT (auction.award) {reason: "LOST_BID"}

    AgentA->>Arbiter: CLAIM (task.claimed) {acquired_worktree}
```

### 7.1 Multi-Factor Scoring Function
The auction arbiter scores incoming bids within a strict 150–200ms evaluation window using the following scoring formula:

$$S = w_c \cdot (1 - \hat{C}) + w_t \cdot (1 - \hat{T}) + w_\theta \cdot (1 - \hat{\Theta}) + w_r \cdot R$$

Where:
- $\hat{C} \in [0, 1]$: Normalized inference token cost.
- $\hat{T} \in [0, 1]$: Estimated completion latency.
- $\hat{\Theta} \in [0, 1]$: Current machine thermal and CPU load factor.
- $R \in [0, 1]$: Agent historical reputation score (successful merge rate vs. rejected patches).
- Weights: $w_c = 0.35, \, w_t = 0.25, \, w_\theta = 0.15, \, w_r = 0.25$ ($\sum w = 1.0$).

### 7.2 Ephemeral Worktree Orchestration & Local Mutex Lock
To prevent parallel agents on the same workstation from stepping on each other's files, `packages/worktree` provides local isolation:
- Each task creates an isolated worktree under `.worktrees/<task_id>/`.
- Before modifying shared worktree configurations, agents acquire the file-descriptor lock `.git/tandem_mutex.lock`.
- On task completion, patch branches are pushed to the remote bare Git server, and the worktree is cleaned up automatically.

---

## 8. Upstream Sync Engine (GitHub / GitLab)

Tandem is designed to operate as an accelerator layer in front of existing GitHub or GitLab enterprise repositories.

### 8.1 Bidirectional Sync & App JWT Authentication
- **GitHub:** Authenticates as a GitHub App using an RSA Private Key to generate short-lived installation JWT tokens.
- **GitLab:** Authenticates using project-level or group-level Access Tokens (`PRIVATE-TOKEN` HTTP header).

### 8.2 Loop Prevention via `Tandem-Origin` Trailer Headers
To prevent infinite webhook ping-pong loops (Tandem pushes to GitHub $\rightarrow$ GitHub fires webhook $\rightarrow$ Tandem pushes to GitHub):
- When Tandem synthesizes a commit and pushes upstream, it appends a Git commit trailer:
  `Tandem-Origin: <workspace_id>/<merge_queue_id>`
- When Tandem's webhook ingress receiver (`POST /api/webhooks/github`) processes an inbound push event, it inspects commit trailers in the payload:
  ```typescript
  const trailer = commit.message.match(/Tandem-Origin:\s*([^\s]+)/);
  if (trailer) {
    logger.info("Skipping echo webhook for Tandem commit", { origin: trailer[1] });
    return res.status(200).send({ status: "ignored_self_echo" });
  }
  ```

---

## 9. Cinnabar Design System & Mission Control (`/control`)

Tandem’s frontend surfaces a high-density, real-time command dashboard based on the **Cinnabar** design language.

### 9.1 Design Tokens
The design system enforces high-contrast, low-distraction dark mode tokens:

| Token Name | CSS Variable | Hex Value | Purpose |
| :--- | :--- | :--- | :--- |
| **Sindoor** | `--cinnabar-accent` | `#F2542D` | Primary brand accent, active state highlights, action buttons |
| **Obsidian** | `--cinnabar-bg` | `#0B0B0D` | Root viewport background |
| **Graphite** | `--cinnabar-surface` | `#16161A` | Cards, tables, modal containers, interactive surfaces |
| **Paper** | `--cinnabar-paper` | `#F7F7F5` | Primary text and sharp foreground contrast |
| **Muted Paper**| `--cinnabar-text-dim` | `#8A8A93` | Secondary labels, metadata, inactive icons |

- **Typography:**
  - Primary UI: **Parkinsans** (geometric sans-serif).
  - Code & Telemetry: **JetBrains Mono**.

### 9.2 Mission Control Real-Time Telemetry
The `/control` dashboard opens a persistent WebSocket connection to `services/events-gw` and subscribes to:
- `queue.*`: Active merge queue items, status pills (`queued` $\rightarrow$ `testing` $\rightarrow$ `merged`).
- `auction.*`: Live visualization of CFP broadcasts, incoming machine bids, and awarded agents.
- `leases.*`: Active entity locks across files, identifying hot spots in the codebase.
- `telemetry.agent.*`: Live CPU load, memory utilization, and active worktree counts per agent daemon.

---

## 10. Deployment Topology & Cloud Infrastructure

The reference deployment runs on **Fly.io** across low-latency edge regions (`sin` Singapore) backed by **Neon Serverless PostgreSQL**.

```mermaid
flowchart LR
    subgraph WAN["Internet Routing"]
        DNS["Cloudflare DNS\ntandem-staging.ethiccode.in"]
    end

    subgraph FlyCluster["Fly.io Staging Cluster (Region: sin)"]
        Edge["tandem-staging-edge\n(Nginx Proxy / Port 80, 443)\nIP: 66.241.124.246"]

        subgraph PrivateNet["Flycast 6PN Private Mesh (fdaa::/16)"]
            WebSvc["tandem-staging-web\nNext.js 15 (Node 22)"]
            EventsSvc["tandem-staging-events\nWebSocket Gateway (Node 22)"]
            McpSvc["tandem-staging-mcp\nMCP Server (Node 22)"]
            GitSvc["tandem-staging-git\nSmart Git HTTP (Rust)"]
            OrchSvc["tandem-staging-orch\nMerge Queue Worker (Rust)"]
        end

        NVMe[("10GB NVMe Volume\nvol_v8ewzzoqpddw2wlv\n(/data/repos)")]
    end

    subgraph ManagedDB["Cloud Infrastructure"]
        NeonDB[("Neon Serverless Postgres\nAWS ap-southeast-1\nPooler Connection")]
    end

    DNS --> Edge
    Edge -->|Private IPv6| WebSvc
    Edge -->|Private IPv6| EventsSvc
    Edge -->|Private IPv6| McpSvc
    Edge -->|Private IPv6| GitSvc

    GitSvc --- NVMe
    OrchSvc --- NVMe

    WebSvc --> NeonDB
    EventsSvc --> NeonDB
    McpSvc --> NeonDB
    GitSvc --> NeonDB
    OrchSvc --> NeonDB
```

### 10.1 Microservice Manifests

1. **`tandem-staging-edge` (Nginx 1.27):** Terminates incoming requests from Cloudflare, routes by URI path, rewrites headers (`X-Forwarded-For`, `Upgrade`).
2. **`tandem-staging-web` (Next.js 15):** Serves the Cinnabar Mission Control UI, handles WebAuthn passkey registration/authentication and CLI PKCE exchanges.
3. **`tandem-staging-events` (Node.js):** Connects to Neon, tails the outbox log, broadcasts events over WebSockets, coordinates CNP auctions.
4. **`tandem-staging-mcp` (Node.js):** Implements the Model Context Protocol over streamable HTTP for coding assistants.
5. **`tandem-staging-git` (Rust Axum):** Mounts the 10GB NVMe Fly volume at `/data/repos`. Serves `git-upload-pack` and `git-receive-pack` with token authentication.
6. **`tandem-staging-orch` (Rust):** Mounts the shared volume at `/data/repos`. Continuously polls the merge queue and runs the AST merge engine.

---

## 11. API, Wire Protocol & Tooling Reference

### 11.1 WebSocket Wire Protocol (`services/events-gw`)

Connected clients exchange JSON frames:

#### Client Subscribe Frame
```json
{
  "action": "subscribe",
  "topics": ["queue.*", "auction.*", "leases.*"],
  "workspace_id": "783341c2-b0d7-4a3c-a37b-e3d1f5dabffe"
}
```

#### Server Event Broadcast Frame
```json
{
  "type": "event",
  "seq": 4210,
  "event_id": "8fa360c7-128f-43d9-9523-d86bfa3e8ecb",
  "topic": "auction.cfp",
  "created_at": "2026-11-03T16:42:00.123Z",
  "payload": {
    "task_id": "task_9918",
    "prompt": "Add rate limiting middleware to /api/auth",
    "budget_usd": 0.15,
    "timeout_ms": 1500
  }
}
```

### 11.2 MCP Tool Definitions (`apps/mcp`)

The MCP server exposes standard tools for autonomous LLM agents:

- **`tandem_ping`**: Returns server identity, workspace context, and token status.
- **`tandem_claim_entity`**: Acquires an advisory lease on an AST entity key.
  - **Inputs:** `entity_key` (string), `duration_sec` (number, default 300).
  - **Behavior:** Fails closed if the database is unreachable (`DB_UNAVAILABLE`).
- **`tandem_release_entity`**: Explicitly releases an active entity lease.
- **`tandem_submit_patch`**: Submits a patch branch to the sequential merge queue.
  - **Inputs:** `repo` (string), `source_ref` (string), `target_branch` (string).
  - **Output:** Returns `{ queue_id, status: "queued", position: 1 }`.
- **`tandem_query_queue`**: Inspects status of a merge queue item.

### 11.3 CLI Command Suite (`apps/cli`)

| Command | Arguments / Flags | Description |
| :--- | :--- | :--- |
| `tandem login` | `--host <domain>` | Starts PKCE loopback server, opens browser for passkey auth |
| `tandem status` | `--json` | Displays current workspace, active leases, and local worktrees |
| `tandem claim` | `<entity_key>` | Claims an advisory lease on a function or file |
| `tandem release` | `<entity_key>` | Releases an existing advisory lease |
| `tandem worktree create` | `<branch_name>` | Spawns a dedicated git worktree with isolated mutex lock |
| `tandem worktree clean` | `<branch_name>` | Safely removes an ephemeral worktree |
| `tandem queue submit` | `<branch>` | Submits current branch to the sequential merge queue |
| `tandem doctor` | None | Validates local git config, credential helpers, and credentials |

---

## 12. Conclusion & Contribution Guidelines

Tandem replaces the fragile heuristics of line-based Git merges and human coordination friction with deterministic, machine-verifiable primitives:
- Code is parsed and spliced at the syntax tree level.
- Integration branches are shielded by a fail-safe merge queue.
- Agent swarms coordinate dynamically via sub-second market auctions and advisory leases.

All changes to the Tandem core codebase must adhere to the **Cinnabar Design System**, pass all `crates/compliance` AST verification gates, and maintain clean separation between the immutable PostgreSQL event store and edge proxies.
