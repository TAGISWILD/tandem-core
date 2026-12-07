# Parallax sync contract

`sync.py` is an exact reference copy of the upstream sync records, not a Python
runtime dependency. `upstream.json` pins the Parallax source revision and SHA-256
of the contract and seven P6 patches imported into Tandem. Patches apply in S01
through S07 order; do not reapply them to this integrated source.

The HTTP wire operations omit actor and request_digest: authenticated identity
and the canonical server digest supply those fields. Protocol version is 1.
Publication routes live under `/api/parallax/v1`; the implementation and role
checks are in `apps/web/lib/parallax` and `db/migrations/20261206*.sql`.

Changes to this contract require an explicit compatible Parallax client change,
refreshed provenance, and replay/access/rebuild tests on both sides. The local
controller's `/v1/continue/*` upstream boundary is separate from this team API.
See [integration status](../../docs/parallax/INTEGRATION.md).
