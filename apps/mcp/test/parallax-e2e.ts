// Run against a disposable migrated database and live Tandem web and MCP
// services. Set PARALLAX_TEST_DATABASE_URL to the fixture-owner connection,
// PARALLAX_TEST_WEB_ORIGIN to web's origin and PARALLAX_TEST_MCP_URL to /mcp/.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import pg from "pg";

const publicationId = "02000000-0000-4000-8000-000000000041";
const sealedId = "02000000-0000-4000-8000-000000000042";
const revision = "02000000-0000-4000-8000-000000000051";
const alice = "s02-projection-alice";
const bob = "s02-projection-bob";

test("HTTP and MCP use current viewer grants after field-only revocation", async (t) => {
  const db = new pg.Client({ connectionString: process.env.PARALLAX_TEST_DATABASE_URL });
  const web = new URL("/api/parallax/v1/", process.env.PARALLAX_TEST_WEB_ORIGIN);
  const mcp = new URL(process.env.PARALLAX_TEST_MCP_URL ?? "");
  await db.connect();
  t.after(() => db.end());
  await db.query(await readFile(new URL("../../../db/tests/parallax_projection_fixtures.sql", import.meta.url), "utf8"));

  async function get(path: string, token = alice, expectedStatus = 200) {
    const response = await fetch(new URL(path, web), { headers: { authorization: `Bearer ${token}` } });
    const body = await response.json();
    assert.equal(response.status, expectedStatus, JSON.stringify(body));
    assert.equal(response.headers.get("cache-control"), "no-store");
    return body;
  }

  let activeClient: Client | undefined;
  async function mcpGet(token: string) {
    const client = new Client({ name: "parallax-e2e", version: "0" });
    await client.connect(new StreamableHTTPClientTransport(mcp, {
      requestInit: { headers: { authorization: `Bearer ${token}` } },
    }));
    activeClient = client;
    return client;
  }
  t.after(() => activeClient?.close());
  async function call(client: Client, name: string, args: Record<string, unknown>) {
    const result = await client.callTool({ name, arguments: args });
    assert.equal(result.isError, undefined);
    const content = result.content as { type: string; text: string }[];
    return JSON.parse(content[0].text);
  }

  const aliceMcp = await mcpGet(alice);
  const directPath = "publications/" + publicationId;
  const before = await get(directPath);
  assert.equal(before.revision_id, revision);
  assert.equal(before.fields.title, "Orchid Launch Title");
  assert.equal(before.fields.conclusion, "Pilot improved throughput.");
  assert.doesNotMatch(JSON.stringify(before), /Nimbus|Sealed|Undeclared|Nested private/);
  assert.deepEqual(await call(aliceMcp, "tandem_get_publication", { publication_id: publicationId }), before);
  assert.equal((await get("search?title_only=true&q=Orchid")).projections[0].snippet, "Orchid Launch Title");
  assert.equal((await get("search?q=Nimbus")).total, 0);
  assert.equal((await get("search?q=Nimbus", bob)).total, 1);
  assert.deepEqual(await get("publications/" + sealedId, alice, 404),
    await get("publications/02000000-0000-4000-8000-000000009999", alice, 404));
  await get(directPath, "s02-projection-other", 404);
  await get(directPath, "s02-projection-publisher-only", 401);

  const delayed = await db.query<{ publication_id: string }>(
    "SELECT publication_id FROM parallax.feed WHERE workspace_id = $1 AND seq = 1",
    ["02000000-0000-4000-8000-000000000001"],
  );
  await db.query(
    `UPDATE parallax.audience_grant SET revoked_at = now()
     WHERE workspace_id = $1 AND publication_id = $2 AND field_name = 'title' AND grantee_id = $3`,
    ["02000000-0000-4000-8000-000000000001", publicationId, "02000000-0000-4000-8000-000000000012"],
  );

  const after = await get("publications/" + delayed.rows[0].publication_id);
  assert.notEqual(after.access_generation, before.access_generation);
  assert.equal(after.revision_id, revision);
  assert.equal(after.fields.conclusion, before.fields.conclusion);
  assert.doesNotMatch(JSON.stringify(after), /Orchid|Nimbus|Sealed/);
  assert.deepEqual(await call(aliceMcp, "tandem_get_publication", { publication_id: publicationId }), after);
  const listed = await get("publications");
  assert.deepEqual(await get("export"), listed);
  assert.doesNotMatch(JSON.stringify(listed), /Orchid|Nimbus|Sealed/);
  const search = await get("search?title_only=true&q=Orchid");
  assert.equal(search.total, 0);
  assert.deepEqual(search.projections, []);
  assert.deepEqual(await call(aliceMcp, "tandem_search_publications", { q: "Orchid", title_only: true }), search);
  assert.equal((await get("search?q=Pilot&limit=1")).total, 2);
  assert.equal((await get("search?title_only=true&q=Orchid", bob)).total, 1);
  assert.equal((await get(directPath, bob)).fields.title, before.fields.title);
});
