# Submission receipt recovery validation

Candidate base: Tandem `8543315890332b793baa9ebec0bbdca78849dec3`.
Client and upstream patch: Parallax `a6e26bcb8a729bd4889cac5b7172b2371ffa6d0c`
(PR #36). Initially checked on 2026-12-09. The deployed release and subsequent recovery
evidence are in [HOSTING.md](HOSTING.md). These checks do not certify the
installed Parallax runtime.

## Problem and behavior

A submission may commit while its HTTP acknowledgement is lost. If its local
source becomes quarantined, retrying the full request could transmit content
that is no longer eligible for publication. The read-only receipt endpoint lets
the client learn the committed result using only repository and ticket IDs.

The SQL function requires a current publish-scoped human session and filters by
workspace, repository, original principal and submit action. It returns only the
operation ID, result and object version. It does not change publications, feed
rows or ownership. A retained receipt can outlive the ticket's replay window.
Readability follows physical pruning even when `expires_at` has passed; this
does not extend mutation replay authorization. An absent receipt remains ambiguous; it is not permission to retransmit content.

## Checks completed

- Frozen pnpm install, CLI build, workspace typechecking, workspace JavaScript
  tests, web production build and 11 backup unit tests passed locally.
- Parallax focused sync/store/card suite: 196 passed at the pinned client head.
- Complete native M3 registry: 10 passed in 60.22 seconds, zero skipped, against
  PostgreSQL 18.3 and actual role-bound web/MCP/gateway/orchestrator services.
- An isolated PostgreSQL 16 container on Storm passed all 26 migrations
  up/down/up, the existing data-plane and publication SQL assertions, and the
  lease race (200 claimants, one winner). It used a separate generated container,
  network and source directory; the production database was not modified.
- HTTP assertions cover lost acknowledgements, applied and conflict receipts,
  wrong publisher/repository, missing publish scope, revoked credentials,
  non-CLI tokens, non-human principals, membership deletion/demotion, suspended
  serving, invalid credentials,
  malformed and content-bearing request bodies, non-submit tickets, ticket
  expiry, expired-but-unpruned metadata, receipt pruning, and unchanged publication-revision/feed counts.

The HTTP tests run as part of the M3 operation-replay scenario. The candidate later passed full M3 on PostgreSQL 16.16: 10 passed in 119.60
seconds, zero skipped. Deployment, public HTTPS validation and off-host SQL+web
recovery evidence are recorded in [HOSTING.md](HOSTING.md). Rust service sources are unchanged; the
native run reused the previously built matching orchestrator binary.

## Rollout boundaries

Review this change and Parallax PR #36 before merge. Stage the additive migration
and web route together, after a fresh backup and isolated PostgreSQL 16 checks.
Preserve Storm's `storm-staging` features and its existing PostgreSQL/Git services.
Check the receipt route rejects unauthenticated requests, then verify a synthetic
publisher's own receipt without exposing production payloads or bearer tokens.
Keep the previous app images for rollback; do not roll back the live schema.

The current installed Parallax runtime/store must follow its own reviewed
cutover. No app configuration or local memory store was upgraded by these tests.
Real model-to-model continuation and the always-on off-host/seven-day/full-application
recovery gates remain separate. Tandem backup issue #2 remains open.

## Independent code review

Claude reviewed the patch without running commands. The expiry question is
resolved by the explicit physical-retention semantics and the expired-but-unpruned
regression. The conditional role/membership concern is resolved by the existing
`tandem_authenticate` live membership lookup and `tandem_cap_scopes`, plus HTTP
regressions for both demotion and membership deletion. The final complete M3 run
passed, including all 401 mappings. No remaining actionable code defect was
identified. This is not independent test execution or an owner approval on GitHub.
