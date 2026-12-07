# Review and validation — 2026-12-08

This records the initial source integration. Subsequent Storm deployment and
PostgreSQL 16 acceptance evidence are recorded in [HOSTING.md](HOSTING.md).

## PR review disposition

| PR | Reviewed source | Outcome |
| --- | --- | --- |
| [#4](https://github.com/TAGISWILD/tandem-core/pull/4) | `85769d6c9cba210c612e08d2e4533d74259c2953` | No actionable blocker found in the local controller scope. 14 controller tests and a real Parallax HTTP continuation/restart smoke pass. Merged as `97454dae76b2fb129217a9f6dbaab3f46ece1db8`. |
| [#5](https://github.com/TAGISWILD/tandem-core/pull/5) | `7701c390a82a4892315358c5c0c16371341a2f9f` | P2: a Docker launch timeout after container creation skipped cleanup because no container ID was assigned. Reproduced with a failing regression, fixed in `d0a1c95df6ae91b333029c5f3201cafad05585f3`, then all 11 tests passed. Merged as `f6d81e3585348e02451ff63c757595ebafffea7e`. |

The backup fix resolves the uniquely generated name and ownership label if the
launch acknowledgement is lost, then rechecks ownership before removal. Docker
unavailability still makes cleanup fail explicitly; it cannot promise cleanup
while the daemon is unreachable. The regression uses fake Docker, not a real
server timeout. Neither PR had hosted CI checks when reviewed. No GitHub review
approval was fabricated; these findings and locally rerun checks support the
user-authorized merges.

## Integration reviewed

Parallax P6 server changes previously existed only as patch artifacts in Parallax.
All seven patches now apply to the actual Tandem source tree, with nine migrations,
HTTP operations/current projections/rebuild, MCP reads through the same policy,
opaque wake-ups, advisory claims and scheduled maintenance/recovery routines.
The imported source revision and SHA-256 hashes are pinned in
[the contract manifest](../../contracts/parallax/upstream.json).

The root README, web description and integration guide now describe Tandem as
Parallax's orchestration/team backend. Existing service identities and protocol
paths remain compatible. The original standalone planning documents are labelled
historical. No runtime dependency on PRISM was introduced.

## Validation of the integrated source

Environment: Node 25.9.0, pnpm 11.2.2, Rust 1.99.1, native PostgreSQL 18.3.
Parallax source: `d9d3372` (full SHA in the manifest). All database/service fixtures
were disposable; no live database, installed app configuration or server changed.

| Check | Result |
| --- | --- |
| Frozen dependency install and CLI build | Pass; esbuild explicitly allowed |
| Workspace TypeScript checks | Pass |
| Workspace JavaScript tests | 57 passed, zero skipped |
| Rust workspace tests | 49 passed |
| Backup unit tests | 11 passed, including lost launch acknowledgement |
| Real Parallax HTTP controller smoke | Pass; create/save/select/preview/accept/read, holder generation 1 survives controller restart; actual model execution false |
| SQL migrations | All 17 up/down/up passed |
| SQL data-plane, publication roles, projections and operation assertions | Pass |
| Commit-order/replay feed concurrency | 4 passed |
| HTTP operation replay | Pass |
| HTTP/MCP field revocation | Pass |
| Deletion/purge/isolated authoritative recovery | Pass |
| Two-gateway advisory wake fixture | Pass |
| **Complete Parallax M3 registry after dependency fixes** | **9 passed in 59.86 seconds, zero skipped or expected failures** |
| Web production build after dependency fixes | Pass |
| Dependency audit | No known vulnerabilities found |
| Python runner Ruff, pinned provenance and diff whitespace | Pass |

The native M3 runner launches separate role-bound services and fixture databases.
It exercises the actual two-client access matrix, replay/concurrency, client
rebuild/CLI recovery, current HTTP/MCP revocation, two gateways, and scheduled
purge through the real orchestrator. Parallax's gate rejects omitted or skipped
scenarios. Run [scripts/test-parallax-m3.py](../../scripts/test-parallax-m3.py) as
described in [INTEGRATION.md](INTEGRATION.md). PostgreSQL 16 hosted acceptance
remains necessary; a local PostgreSQL 18 pass does not certify a deployed target.

## Dependency fixes

The existing lockfile audit found advisories. Next.js is now 16.4.5, ws is 8.23.0,
and scoped overrides select @hono/node-server 2.1.6 and cross-spawn 7.1.1.
Build, typechecking, JavaScript tests and the full M3 gate were rerun afterward.
Reference advisories: [Next.js](https://github.com/advisories/GHSA-f3mh-rxg3-f5g2),
[ws](https://github.com/advisories/GHSA-37g9-w4hg-h9qr),
[Hono Node adapter](https://github.com/advisories/GHSA-qv5m-9pm6-hqp3),
[cross-spawn](https://github.com/advisories/GHSA-w3gc-668g-rf8f).
An audit result reflects the registry at validation time, not a general security
certification.

## Limits and remaining release evidence

No production deployment was performed. Hosted PostgreSQL 16 checks, actual
model-to-model task success, seven-day recovery history, off-host custody and
operational alerting remain outside this local source completion. Keep issues
[#2](https://github.com/TAGISWILD/tandem-core/issues/2) and
[#3](https://github.com/TAGISWILD/tandem-core/issues/3) open. The public controller
must not be enabled by forwarding the local-only HTTP API.
