// Run against a disposable migrated database and a live Tandem web service.
// Set PARALLAX_TEST_DATABASE_URL to the fixture-owner connection and
// PARALLAX_TEST_WEB_ORIGIN to the service origin.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import pg from "pg";

const workspace = "02000000-0000-4000-8000-000000000001";
const scope = "02000000-0000-4000-8000-000000000021";
const author = "s02-projection-publisher-only";
const reviewer = "s02-projection-bob";
const reader = "s02-projection-alice";
const otherPublisher = "s08-other-publisher";

test("publication mutations preserve one committed result across replay", async (t) => {
  const db = new pg.Client({ connectionString: process.env.PARALLAX_TEST_DATABASE_URL });
  const base = new URL("/api/parallax/v1/", process.env.PARALLAX_TEST_WEB_ORIGIN);
  await db.connect();
  t.after(() => db.end());
  await db.query(await readFile(new URL("../../../db/tests/parallax_projection_fixtures.sql", import.meta.url), "utf8"));
  await db.query("UPDATE api_token SET scopes = scopes || '{parallax:review}'::text[] WHERE hash IN (sha256($1), sha256($2))",
    [author, reviewer]);
  await db.query("INSERT INTO api_token (workspace_id, principal_id, kind, hash, scopes, last_used_at) VALUES ($1, $2, 'cli_session', sha256($3), '{parallax:publish}', now())",
    [workspace, "02000000-0000-4000-8000-000000000013", otherPublisher]);
  await db.query("UPDATE membership SET role = 'admin' WHERE workspace_id = $1 AND principal_id = $2",
    [workspace, "02000000-0000-4000-8000-000000000011"]);

  async function post(path: string, token: string, body: object, status: number) {
    const response = await fetch(new URL(path, base), {
      method: "POST",
      headers: { authorization: "Bearer " + token, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    const value = await response.json();
    assert.equal(response.status, status, JSON.stringify(value));
    assert.equal(response.headers.get("cache-control"), "no-store");
    return value;
  }
  async function ticket(token: string) {
    const issued = await post("ops/ticket", token, { scope }, 201);
    assert.equal(issued.protocol_version, 1);
    assert.ok(Date.parse(issued.expires_at) > Date.now() + 6 * 86400_000);
    return issued.operation_id;
  }
  async function get(id: string, status = 200) {
    const response = await fetch(new URL("publications/" + id, base), { headers: { authorization: "Bearer " + reader } });
    const body = await response.json();
    assert.equal(response.status, status, JSON.stringify(body));
    return body;
  }
  const source = randomUUID(), publication = randomUUID(), revision = randomUUID();
  const registerId = await ticket(author), submitId = await ticket(author);
  const envelope = (operation_id: string, action: string, object_id: string, expected_version: number | null,
                    payload: object, depends_on: string[] = []) => ({
    operation_id, action, scope, object_type: action === "register_source" ? "source" : "publication",
    object_id, expected_version, payload, depends_on, protocol_version: 1,
  });
  const proposal = { source_id: source, source_generation: 0, revision_id: revision, preview_confirmed: true,
    projection: { title: "S03 trial", conclusion: "approved result" }, dependencies: [] };
  const submit = envelope(submitId, "submit", publication, null, proposal, [registerId]);
  assert.equal((await post("ops", author, submit, 409)).error, "dependency_pending");
  assert.equal((await post("ops", author, { ...submit, payload: { ...proposal, revision_id: randomUUID() } }, 409)).error,
    "operation_reused");
  assert.equal((await post("ops", author, envelope(registerId, "register_source", source, null, {}), 200)).result, "applied");

  // Leave the committed response body unread. Retrying the same ID recovers it.
  const lost = await fetch(new URL("ops", base), {
    method: "POST", headers: { authorization: "Bearer " + author, "content-type": "application/json" },
    body: JSON.stringify(submit),
  });
  assert.equal(lost.status, 200);
  await lost.body?.cancel();
  const replay = await post("ops", author, { ...submit, payload: { ...proposal, projection: {
    conclusion: "approved result", title: "S03 trial",
  } } }, 200);
  assert.equal(replay.object_version, 1);
  assert.equal(replay.result, "applied");
  assert.deepEqual(Object.keys(replay).sort(), ["object_version", "operation_id", "request_digest", "result"]);
  assert.match(replay.request_digest, /^[a-f0-9]{64}$/);
  // A blocked local source must reconcile without retransmitting its projection.
  const receiptRequest = { scope, operation_id: submitId };
  const counts = await db.query("SELECT (SELECT count(*) FROM parallax.publication_revision)::int AS revisions, (SELECT count(*) FROM parallax.feed)::int AS feed");
  assert.deepEqual(await post("ops/receipt", author, receiptRequest, 200), {
    operation_id: submitId, receipt: { result: "applied", object_version: 1 },
  });
  assert.deepEqual((await db.query("SELECT (SELECT count(*) FROM parallax.publication_revision)::int AS revisions, (SELECT count(*) FROM parallax.feed)::int AS feed")).rows, counts.rows);
  // Neither a different publisher nor a different repository can read the receipt.
  assert.deepEqual(await post("ops/receipt", otherPublisher, receiptRequest, 200), { operation_id: submitId, receipt: null });
  assert.deepEqual(await post("ops/receipt", author, { ...receiptRequest, scope: randomUUID() }, 200), { operation_id: submitId, receipt: null });
  assert.equal((await post("ops/receipt", reader, receiptRequest, 401)).error, "unauthorised");
  assert.equal((await post("ops/receipt", "invalid-bearer", receiptRequest, 401)).error, "unauthorised");
  assert.equal((await post("ops/receipt", author, { ...receiptRequest, projection: proposal.projection }, 400)).error, "invalid_operation");
  assert.equal((await post("ops/receipt", author, { scope, operation_id: "not-a-ticket" }, 400)).error, "invalid_operation");
  assert.equal((await db.query("SELECT count(*)::int AS count FROM parallax.operation_receipt WHERE operation_id = $1 AND action = 'register_source'", [registerId])).rows[0].count, 1);
  assert.deepEqual(await post("ops/receipt", author, { scope, operation_id: registerId }, 200), { operation_id: registerId, receipt: null });
  // Reauthorize every read, including a retained receipt owned by this principal.
  await db.query("UPDATE api_token SET revoked_at = now() WHERE hash = sha256($1)", [author]);
  assert.equal((await post("ops/receipt", author, receiptRequest, 401)).error, "unauthorised");
  await db.query("UPDATE api_token SET revoked_at = NULL WHERE hash = sha256($1)", [author]);
  for (const kind of ["pat", "web_session", "agent", "service"]) {
    await db.query("UPDATE api_token SET kind = $1 WHERE hash = sha256($2)", [kind, author]);
    assert.equal((await post("ops/receipt", author, receiptRequest, 401)).error, "unauthorised");
  }
  await db.query("UPDATE api_token SET kind = 'cli_session' WHERE hash = sha256($1)", [author]);
  await db.query("UPDATE parallax.workspace_state SET serving_suspended = true WHERE workspace_id = $1", [workspace]);
  assert.equal((await post("ops/receipt", author, receiptRequest, 401)).error, "unauthorised");
  await db.query("UPDATE parallax.workspace_state SET serving_suspended = false WHERE workspace_id = $1", [workspace]);
  await db.query("UPDATE membership SET role = 'viewer' WHERE workspace_id = $1 AND principal_id = $2",
    [workspace, "02000000-0000-4000-8000-000000000011"]);
  assert.equal((await post("ops/receipt", author, receiptRequest, 401)).error, "unauthorised");
  await db.query("DELETE FROM membership WHERE workspace_id = $1 AND principal_id = $2",
    [workspace, "02000000-0000-4000-8000-000000000011"]);
  assert.equal((await post("ops/receipt", author, receiptRequest, 401)).error, "unauthorised");
  await db.query("INSERT INTO membership (workspace_id, principal_id, role) VALUES ($1, $2, 'admin')",
    [workspace, "02000000-0000-4000-8000-000000000011"]);
  await db.query("UPDATE principal SET kind = 'agent' WHERE id = $1", ["02000000-0000-4000-8000-000000000011"]);
  assert.equal((await post("ops/receipt", author, receiptRequest, 401)).error, "unauthorised");
  await db.query("UPDATE principal SET kind = 'human' WHERE id = $1", ["02000000-0000-4000-8000-000000000011"]);
  assert.equal((await post("ops/receipt", author, receiptRequest, 200)).receipt.result, "applied");
  assert.equal((await post("ops", reviewer, submit, 401)).error, "unauthorised");
  await get(publication, 404);

  const grants = [{ field_name: "title" }, { field_name: "conclusion" }];
  const selfApproval = envelope(await ticket(author), "approve", publication, 1, { revision_id: revision, grants });
  assert.equal((await post("ops", author, selfApproval, 401)).error, "unauthorised");
  const approval = envelope(await ticket(reviewer), "approve", publication, 1, { revision_id: revision, grants });
  const approvals = await Promise.all([post("ops", reviewer, approval, 200), post("ops", reviewer, approval, 200)]);
  assert.deepEqual(approvals[0], approvals[1]);
  assert.equal(approvals[0].object_version, 2);
  assert.equal((await get(publication)).revision_id, revision);

  const competing = { ...proposal, revision_id: randomUUID(), projection: { title: "private conflict" } };
  const stale = envelope(await ticket(author), "submit", publication, 1, competing);
  const conflict = await post("ops", author, stale, 409);
  assert.equal(conflict.result, "conflict");
  assert.equal(conflict.object_version, 2);
  assert.deepEqual(await post("ops/receipt", author, { scope, operation_id: stale.operation_id }, 200), {
    operation_id: stale.operation_id, receipt: { result: "conflict", object_version: 2 },
  });
  assert.deepEqual(await post("ops", author, stale, 409), conflict);
  assert.doesNotMatch(JSON.stringify(conflict), /private conflict/);
  assert.equal((await get(publication)).fields.title, "S03 trial");
  const stored = await db.query("SELECT proposal FROM parallax.operation_conflict WHERE workspace_id = $1 AND operation_id = $2",
    [workspace, stale.operation_id]);
  assert.deepEqual(stored.rows[0].proposal, competing);
  const feed = await db.query(
    "SELECT operation_id, count(*)::int AS count FROM parallax.feed WHERE operation_id = ANY($1::uuid[]) GROUP BY operation_id",
    [[submitId, approval.operation_id, stale.operation_id]],
  );
  assert.equal(feed.rows.length, 2);
  assert.ok(feed.rows.every((row) => row.count === 1));

  const unsupported = await post("ops", author, { ...submit, protocol_version: 88 }, 400);
  assert.equal(unsupported.supported_protocol_version, 1);
  assert.equal(unsupported.export_path, "/api/parallax/v1/export");
  const revoke = envelope(await ticket(reviewer), "revoke_grant", publication, 2, { revision_id: revision, field_name: "title" });
  assert.equal((await post("ops", reviewer, revoke, 200)).object_version, 3);
  assert.deepEqual((await get(publication)).fields, { conclusion: "approved result" });
  const withdrawal = envelope(await ticket(author), "withdraw", publication, 3, { revision_id: revision });
  const withdrawn = await post("ops", author, withdrawal, 200);
  assert.equal(withdrawn.object_version, 4);
  assert.deepEqual(await post("ops", author, withdrawal, 200), withdrawn);
  await get(publication, 404);
  const deletion = envelope(await ticket(author), "delete", publication, 4, {});
  const deleted = await post("ops", author, deletion, 200);
  assert.equal(deleted.object_version, 5);
  assert.deepEqual(await post("ops", author, deletion, 200), deleted);
  assert.equal((await db.query("SELECT count(*)::int AS count FROM parallax.deletion_generation WHERE publication_id = $1",
    [publication])).rows[0].count, 2);

  await db.query("UPDATE parallax.operation_ticket SET expires_at = now() - interval '1 second' WHERE operation_id = $1",
    [submitId]);
  // Expiry prevents request replay but an existing receipt remains metadata-readable.
  assert.equal((await post("ops", author, submit, 410)).error, "operation_expired");
  assert.deepEqual(await post("ops/receipt", author, receiptRequest, 200), {
    operation_id: submitId, receipt: { result: "applied", object_version: 1 },
  });
  await db.query("UPDATE parallax.operation_receipt SET recorded_at = now() - interval '2 seconds', expires_at = now() - interval '1 second' WHERE operation_id = $1",
    [submitId]);
  // expires_at closes request replay; physically retained metadata is still readable.
  assert.deepEqual(await post("ops/receipt", author, receiptRequest, 200), {
    operation_id: submitId, receipt: { result: "applied", object_version: 1 },
  });
  assert.deepEqual(await post("ops", author, submit, 410), { error: "operation_expired", reconcile: true });
  await ticket(author);
  assert.equal((await db.query("SELECT count(*)::int AS count FROM parallax.operation_receipt WHERE operation_id = $1", [submitId])).rows[0].count, 0);
  assert.deepEqual(await post("ops/receipt", author, receiptRequest, 200), { operation_id: submitId, receipt: null });
  assert.equal((await post("ops", author, submit, 410)).error, "operation_expired");
  await db.query("UPDATE membership SET role = 'viewer' WHERE workspace_id = $1 AND principal_id = $2",
    [workspace, "02000000-0000-4000-8000-000000000013"]);
  assert.equal((await post("ops", reviewer, approval, 401)).error, "unauthorised");
});
