// Local S07 drill. Point TANDEM_S07_TEST_DATABASE_URL at a disposable migrated
// PostgreSQL cluster. This test creates isolated database copies and a recovery login.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { test, type TestContext } from "node:test";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import pg from "pg";

const exec = promisify(execFile);
const workspace = "02000000-0000-4000-8000-000000000001";
const repo = "02000000-0000-4000-8000-000000000021";
const source = "02000000-0000-4000-8000-000000000031";
const pub = "02000000-0000-4000-8000-000000000041";
const surviving = "02000000-0000-4000-8000-000000000043";
const survivorRevision = "02000000-0000-4000-8000-000000000053";
const survivorSource = "07000000-0000-4000-8000-000000000031";
const authorId = "02000000-0000-4000-8000-000000000011";
const aliceId = "02000000-0000-4000-8000-000000000012";
const bobId = "02000000-0000-4000-8000-000000000013";
const author = "s02-projection-publisher-only";
const alice = "s02-projection-alice";
type Db = InstanceType<typeof pg.Client>;

function url(database?: string, role?: string) {
  const address = new URL(process.env.TANDEM_S07_TEST_DATABASE_URL ?? "");
  if (database) address.pathname = "/" + database;
  if (role) address.username = role;
  return address.toString();
}

async function connect(t: TestContext, database?: string, role?: string) {
  const db = new pg.Client({ connectionString: url(database, role) });
  await db.connect();
  t.after(() => db.end());
  return db;
}

async function seed(db: Db, derivatives: boolean) {
  const fixture = await readFile(new URL("../../../db/tests/parallax_projection_fixtures.sql", import.meta.url), "utf8");
  await db.query(fixture);
  await db.query(
    "INSERT INTO parallax.source_lineage (workspace_id,source_id,repo_id,owner_id) VALUES ($1,$2,$3,$4)",
    [workspace, survivorSource, repo, authorId],
  );
  await db.query("UPDATE parallax.publication SET source_id=$1 WHERE workspace_id=$2 AND publication_id=$3",
    [survivorSource, workspace, surviving]);
  const fields = derivatives
    ? { conclusion: "Independent conclusion", "reference.first": "linked private evidence", "derived.second": "transitive private summary" }
    : { conclusion: "Independent conclusion" };
  await db.query("UPDATE parallax.publication_revision SET projection=projection || $1::jsonb WHERE workspace_id=$2 AND revision_id=$3",
    [fields, workspace, survivorRevision]);
  if (derivatives) {
    await db.query(
      `INSERT INTO parallax.projection_dependency VALUES
         ($1,$2,$3,'reference.first',$4,'02000000-0000-4000-8000-000000000051','conclusion'),
         ($1,$2,$3,'derived.second',$2,$3,'reference.first')`,
      [workspace, surviving, survivorRevision, pub],
    );
  }
  await db.query(
    `INSERT INTO parallax.audience_grant (workspace_id,publication_id,revision_id,audience,field_name)
     VALUES ($1,$2,$3,'team','conclusion')`, [workspace, surviving, survivorRevision],
  );
  await db.query(
    `INSERT INTO parallax.moderation (workspace_id,publication_id,revision_id,submitted_by,reviewer_id,decision)
     VALUES ($1,$2,$3,$4,$5,'approve')`, [workspace, surviving, survivorRevision, authorId, bobId],
  );
}

async function ticket(web: Db, token = author) {
  const { rows: [row] } = await web.query(
    "SELECT parallax.issue_operation(sha256(convert_to($1,'UTF8')), $2) AS value", [token, repo],
  );
  assert.equal(typeof row.value.operation_id, "string", JSON.stringify(row.value));
  return row.value.operation_id as string;
}

function request(operation_id: string, action: string, object_id: string, expected_version: number | null,
                 payload: Record<string, unknown> = {}) {
  return { operation_id, scope: repo, action, object_id, expected_version, payload,
    object_type: ["register_source", "delete_source"].includes(action) ? "source" : "publication",
    protocol_version: 1, depends_on: [] };
}

async function apply(web: Db, body: ReturnType<typeof request>, token = author) {
  const { rows: [row] } = await web.query(
    "SELECT parallax.apply_operation(sha256(convert_to($1,'UTF8')),$2) AS result", [token, body],
  );
  return row.result;
}

async function snapshot(web: Db, token = alice, cursor?: { workspace: string; principal: string; epoch: string; access_generation: string; position: string }) {
  await web.query("BEGIN ISOLATION LEVEL REPEATABLE READ");
  try {
    const { rows: [row] } = await web.query(
      "SELECT parallax.sync_read(sha256(convert_to($1,'UTF8')),$2,$3,$4,$5,$6,100) AS value",
      [token, cursor?.workspace, cursor?.principal, cursor?.epoch, cursor?.access_generation, cursor?.position],
    );
    await web.query("COMMIT");
    return row.value;
  } catch (error) {
    await web.query("ROLLBACK");
    throw error;
  }
}

async function verifyDeletion(t: TestContext) {
  const owner = await connect(t, "s07_deletion"), web = await connect(t, "s07_deletion", "tandem_web");
  const worker = await connect(t, "s07_deletion", "tandem_orch");
  await seed(owner, true);
  const stale = request(await ticket(web), "submit", randomUUID(), null, {
    source_id: source, source_generation: 0, revision_id: randomUUID(), preview_confirmed: true,
    projection: { title: "stale derivative" }, dependencies: [],
  });
  const derivative = {
    source_id: survivorSource, source_generation: 0, revision_id: randomUUID(), preview_confirmed: true,
    projection: { "reference.removed": "private conflict payload" }, dependencies: [
      { field_name: "reference.removed", publication_id: pub,
        revision_id: "02000000-0000-4000-8000-000000000051", target_field: "conclusion" },
    ],
  };
  // Give this publisher the read scope for its external reference.
  await owner.query("UPDATE api_token SET scopes = scopes || '{parallax:read}'::text[] WHERE hash=sha256($1)", [author]);
  assert.equal((await apply(web, request(await ticket(web), "submit", surviving, 42, derivative))).result, "conflict");

  const { rows: [eligible] } = await worker.query(
    "SELECT parallax.lock_current_source($1,$2,0) AS live", [workspace, source],
  );
  assert.equal(eligible.live, true);
  const sealed = "02000000-0000-4000-8000-000000000042";
  const bob = "s02-projection-bob";
  const visible = async (id: string) => (await snapshot(web, bob)).projections
    .some((item: { publication_id: string }) => item.publication_id === id);
  assert.ok(await visible(pub));
  assert.ok(await visible(sealed));
  const withdrawal = await apply(web, request(await ticket(web), "withdraw", pub, 0,
    { revision_id: "02000000-0000-4000-8000-000000000051" }));
  assert.equal(withdrawal.result, "applied");
  assert.equal(await visible(pub), false);
  assert.ok(await visible(sealed));
  const publicationDeletion = await apply(web, request(await ticket(web), "delete", sealed, 0));
  assert.equal(publicationDeletion.result, "applied");
  assert.equal(await visible(sealed), false);
  const deletion = request(await ticket(web), "delete_source", source, 0);
  const receipt = await apply(web, deletion);
  assert.equal(receipt.object_version, 1);
  assert.equal(receipt.result, "applied");
  assert.deepEqual(await apply(web, deletion), receipt);
  assert.equal((await apply(web, stale)).error, "source_unavailable");
  assert.ok((await apply(web, request(await ticket(web), "register_source", source, null))).error);
  assert.equal((await worker.query("SELECT parallax.lock_current_source($1,$2,0) AS live", [workspace, source])).rows[0].live, false);
  const suppressed = await snapshot(web);
  assert.ok(!suppressed.projections.some((item: { publication_id: string }) => item.publication_id === pub));
  assert.ok((await owner.query(
    "SELECT projection IS NOT NULL AS retained FROM parallax.publication_revision WHERE workspace_id=$1 AND publication_id=$2",
    [workspace, pub],
  )).rows.every((row) => row.retained));

  const { rows: [purge] } = await worker.query("SELECT parallax.maintain_workspace($1) AS count", [workspace]);
  assert.ok(purge.count > 0);
  assert.ok((await owner.query(
    "SELECT projection FROM parallax.publication_revision WHERE workspace_id=$1 AND publication_id=$2", [workspace, pub],
  )).rows.every((row) => row.projection === null));
  const { rows: [retained] } = await owner.query(
    "SELECT projection FROM parallax.publication_revision WHERE workspace_id=$1 AND revision_id=$2", [workspace, survivorRevision],
  );
  assert.deepEqual(retained.projection, { title: "Pilot checklist", conclusion: "Independent conclusion" });
  assert.equal((await owner.query("SELECT count(*)::int AS count FROM parallax.operation_conflict WHERE workspace_id=$1", [workspace])).rows[0].count, 0);
  // Age fixture metadata past each retention window, then exercise the same worker.
  await owner.query(`
    UPDATE parallax.operation_receipt SET recorded_at = now() - interval '9 days', expires_at = now() - interval '2 days';
    UPDATE parallax.operation_ticket SET expires_at = now() - interval '2 days';
    UPDATE parallax.feed SET recorded_at = now() - interval '31 days';
    UPDATE parallax.deletion_generation SET recorded_at = now() - interval '91 days';
    UPDATE parallax.revocation_marker SET recorded_at = now() - interval '91 days';
  `);
  await worker.query("SELECT parallax.maintain_workspace($1)", [workspace]);
  for (const table of ["operation_receipt", "operation_ticket", "feed", "deletion_generation", "revocation_marker"]) {
    assert.equal((await owner.query(`SELECT count(*)::int AS count FROM parallax.${table} WHERE workspace_id=$1`, [workspace])).rows[0].count, 0);
  }
  assert.equal((await owner.query("SELECT count(*)::int AS count FROM parallax.retired_identity WHERE workspace_id=$1", [workspace])).rows[0].count, 3);
}

test("purge and isolated restore enforce deletion and acknowledged access restrictions", { timeout: 90_000 }, async (t) => {
  const setup = await connect(t, "template1");
  await setup.query("CREATE ROLE s07_operator LOGIN IN ROLE parallax_maintenance");
  await setup.query("CREATE DATABASE s07_deletion TEMPLATE postgres");
  await setup.query("CREATE DATABASE s07_authority TEMPLATE postgres");
  await verifyDeletion(t);

  const sourceOwner = new pg.Client({ connectionString: url("s07_authority") });
  await sourceOwner.connect();
  await seed(sourceOwner, false);
  const passkey = "07000000-0000-4000-8000-000000000044";
  await sourceOwner.query("INSERT INTO webauthn_credential (id,principal_id,credential_id,public_key,backup_eligible,backup_state) VALUES ($1,$2,'retired-key','fixture-public-key',false,false)",
    [passkey, aliceId]);
  await sourceOwner.end();
  const backup = new Date().toISOString();
  await setup.query("CREATE DATABASE s07_backup TEMPLATE s07_authority");
  await setup.query("CREATE DATABASE s07_restored TEMPLATE s07_backup");

  const owner = await connect(t, "s07_authority"), web = await connect(t, "s07_authority", "tandem_web");
  const targetOwner = await connect(t, "s07_restored"), targetWeb = await connect(t, "s07_restored", "tandem_web");
  const staleCursor = await snapshot(targetWeb);
  assert.ok(staleCursor.projections.some((item: { publication_id: string }) => item.publication_id === pub));
  const staleTicket = await ticket(targetWeb);
  assert.equal((await apply(web, request(await ticket(web), "delete_source", source, 0))).result, "applied");
  const missingFromBackup = randomUUID();
  assert.equal((await apply(web, request(await ticket(web), "register_source", missingFromBackup, null))).result, "applied");
  assert.equal((await apply(web, request(await ticket(web), "delete_source", missingFromBackup, 0))).result, "applied");
  await owner.query("UPDATE parallax.audience_grant SET revoked_at=now() WHERE workspace_id=$1 AND publication_id=$2 AND field_name='title'", [workspace, surviving]);
  await owner.query("DELETE FROM public.membership WHERE workspace_id=$1 AND principal_id=$2", [workspace, bobId]);
  await owner.query("DELETE FROM webauthn_credential WHERE id=$1", [passkey]);

  const script = new URL("../scripts/parallax-recover.ts", import.meta.url);
  const options = {
    env: { ...process.env, TANDEM_PARALLAX_RESTORE_DATABASE_URL: url("s07_restored", "s07_operator"),
      TANDEM_PARALLAX_AUTHORITY_DATABASE_URL: url("s07_authority", "s07_operator") },
  };
  const started = performance.now();
  await assert.rejects(exec(process.execPath, [fileURLToPath(script), workspace, backup], {
    env: { ...options.env, TANDEM_PARALLAX_AUTHORITY_DATABASE_URL: "postgres://s07_operator@127.0.0.1:1/s07_unavailable" },
  }), /Recovery did not reopen/);
  assert.deepEqual(await snapshot(targetWeb), { error: "unauthorised" });
  const { stdout } = await exec(process.execPath, [fileURLToPath(script), workspace, backup], options);
  assert.equal(JSON.parse(stdout).restored, true);
  assert.deepEqual(await snapshot(targetWeb), { error: "unauthorised" }, "previous CLI sessions stay revoked");
  const freshAlice = "s07-fresh-alice", freshAuthor = "s07-fresh-author", freshBob = "s07-fresh-bob";
  await targetOwner.query(
    `INSERT INTO api_token(workspace_id,principal_id,kind,hash,scopes) VALUES
      ($1,$2,'cli_session',sha256($5),'{parallax:read}'),
      ($1,$3,'cli_session',sha256($6),'{parallax:publish}'),
      ($1,$4,'cli_session',sha256($7),'{parallax:read}')`,
    [workspace, aliceId, authorId, bobId, freshAlice, freshAuthor, freshBob],
  );
  assert.deepEqual(await snapshot(targetWeb, freshAlice, staleCursor), { error: "cursor_expired" });
  assert.deepEqual(await snapshot(targetWeb, freshBob), { error: "unauthorised" });
  const current = await snapshot(targetWeb, freshAlice);
  assert.deepEqual(current.projections.map((item: { publication_id: string }) => item.publication_id), [surviving]);
  assert.deepEqual(current.projections[0].fields, { conclusion: "Independent conclusion" });
  assert.equal((await targetOwner.query("SELECT count(*)::int AS count FROM webauthn_credential WHERE id=$1", [passkey])).rows[0].count, 0);
  assert.ok((await apply(targetWeb, request(await ticket(targetWeb, freshAuthor), "register_source", missingFromBackup, null), freshAuthor)).error);
  assert.equal((await apply(targetWeb, request(staleTicket, "register_source", randomUUID(), null), freshAuthor)).error, "operation_expired");
  const { rows: [audit] } = await targetOwner.query(
    "SELECT operator_login, round(extract(epoch FROM authority_at-backup_at)::numeric, 3)::text AS gap_seconds FROM parallax.recovery_audit WHERE workspace_id=$1",
    [workspace],
  );
  assert.equal(audit.operator_login, "s07_operator");
  console.log(JSON.stringify({ backupGapSeconds: Number(audit.gap_seconds), reopenMs: Math.round(performance.now() - started) }));
});
