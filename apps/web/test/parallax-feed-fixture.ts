import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import pg from "pg";

export type Db = InstanceType<typeof pg.Client>;
export type Workspace = { id: string; repo: string; token: string };
export type Receipt = {
  operation_id: string;
  request_digest: string;
  result: "applied" | "conflict";
  object_version: number | null;
};
export type OperationResult = Receipt | { error: string };
export type Operation = {
  operation_id: string;
  scope: string;
  object_id: string;
  object_type: "source" | "publication";
  action: "register_source" | "submit";
  expected_version: null;
  protocol_version: 1;
  depends_on: string[];
  payload: Record<string, unknown>;
};

export async function connect(role: "owner" | "web"): Promise<Db> {
  const url = role === "owner" ? process.env.PARALLAX_TEST_DATABASE_URL : process.env.PARALLAX_TEST_WEB_DATABASE_URL;
  assert.ok(url, "Set both PARALLAX_TEST database URLs to a disposable migrated database.");
  const client = new pg.Client({ connectionString: url, statement_timeout: 15_000 });
  await client.connect();
  try {
    const { rows: [identity] } = await client.query("SELECT current_user AS name");
    if (role === "web") assert.equal(identity.name, "tandem_web");
    else assert.notEqual(identity.name, "tandem_web");
    return client;
  } catch (error) {
    await client.end();
    throw error;
  }
}

export async function workspace(owner: Db): Promise<Workspace> {
  const id = randomUUID(), repo = randomUUID(), actor = randomUUID(), token = randomBytes(32).toString("hex");
  await owner.query("INSERT INTO workspace (id, slug, name) VALUES ($1, $2, 'Feed fixture')", [id, "p6-feed-" + id]);
  await owner.query("INSERT INTO repo (id, workspace_id, name) VALUES ($1, $2, 'core')", [repo, id]);
  await owner.query("INSERT INTO principal (id, kind, display_name) VALUES ($1, 'human', 'Feed fixture')", [actor]);
  await owner.query("INSERT INTO membership (workspace_id, principal_id, role) VALUES ($1, $2, 'maintainer')", [id, actor]);
  await owner.query(
    `INSERT INTO api_token (workspace_id, principal_id, kind, hash, scopes, last_used_at)
     VALUES ($1, $2, 'cli_session', sha256(convert_to($3, 'UTF8')), '{parallax:publish}', now())`,
    [id, actor, token],
  );
  return { id, repo, token };
}

export async function ticket(web: Db, scope: Workspace): Promise<string> {
  const { rows: [row] } = await web.query(
    "SELECT parallax.issue_operation(sha256(convert_to($1, 'UTF8')), $2) AS value", [scope.token, scope.repo],
  );
  assert.equal(typeof row.value.operation_id, "string", JSON.stringify(row.value));
  return row.value.operation_id;
}

export async function sourceOperation(web: Db, scope: Workspace, dependsOn: string[] = []): Promise<Operation> {
  return {
    operation_id: await ticket(web, scope), scope: scope.repo, object_id: randomUUID(),
    object_type: "source", action: "register_source", expected_version: null, protocol_version: 1,
    depends_on: dependsOn, payload: {},
  };
}

export async function apply(web: Db, scope: Workspace, body: Operation): Promise<OperationResult> {
  const { rows: [row] } = await web.query(
    "SELECT parallax.apply_operation(sha256(convert_to($1, 'UTF8')), $2) AS value", [scope.token, body],
  );
  return row.value;
}

export function expectApplied(result: OperationResult): asserts result is Receipt {
  assert.ok("result" in result && result.result === "applied", JSON.stringify(result));
}

export async function window(owner: Db, scope: Workspace, after = "0", limit = 100) {
  const result = await owner.query<{
    head: string;
    scanned_through: string;
    entries: { seq: string; kind: string; publication_id: string | null; revision_id: string | null }[];
  }>("SELECT * FROM parallax.feed_window($1, $2, $3)", [scope.id, after, limit]);
  assert.equal(result.rowCount, 1);
  return result.rows[0];
}
