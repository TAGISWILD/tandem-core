import { test } from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { buildServer } from "../src/tools.ts";

async function connect() {
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await buildServer().connect(serverSide);
  const client = new Client({ name: "test", version: "0" });
  await client.connect(clientSide);
  return client;
}

async function call(client: Client, name: string, args: Record<string, unknown> = {}) {
  const res = await client.callTool({ name, arguments: args });
  const text = (res.content as { type: string; text: string }[])[0].text;
  return { isError: res.isError, text, body: res.isError ? undefined : JSON.parse(text) };
}

test("lists the Cinnabar, collaboration and Parallax tools", async () => {
  const { tools } = await (await connect()).listTools();
  assert.deepEqual(tools.map((t) => t.name).sort(), [
    "tandem_board_add",
    "tandem_board_get",
    "tandem_board_tick",
    "tandem_channel_post",
    "tandem_channel_read",
    "tandem_claim_entity",
    "tandem_get_component",
    "tandem_get_design_tokens",
    "tandem_get_publication",
    "tandem_list_repos",
    "tandem_ping",
    "tandem_plan_propose",
    "tandem_progress_share",
    "tandem_search_publications",
  ]);
});

test("collaboration tools refuse without an identity", async () => {
  const { isError, text } = await call(await connect(), "tandem_channel_post", { repo: "x", text: "hi" });
  assert.equal(isError, true);
  assert.match(text, /authentication required/);
});

test("tandem_claim_entity fails closed with DB_UNAVAILABLE when database is unreachable", async () => {
  const { body } = await call(await connect(), "tandem_claim_entity", {
    repo_id: "00000000-0000-0000-0000-000000000001",
    entity_keys: ["ts:src/app.ts#function:init"],
    mode: "exclusive",
    ttl_s: 120,
    base_commit: "abc123sha",
  });
  assert.deepEqual(body.granted, []);
  assert.deepEqual(body.denied, ["ts:src/app.ts#function:init"]);
  assert.equal(body.reason, "DB_UNAVAILABLE");
});

test("tandem_get_design_tokens returns the native palette, typography, radii and motion", async () => {
  const { body } = await call(await connect(), "tandem_get_design_tokens");
  assert.equal(body.palette.sindoor.value, "#F2542D");
  assert.equal(body.palette.obsidian.value, "#0B0B0D");
  assert.equal(body.palette.graphite.value, "#16161A");
  assert.equal(body.palette.paper.value, "#F7F7F5");
  assert.equal(body.palette.sindoor.css, "--color-accent");
  assert.match(body.palette.sindoor.oklch, /^oklch\(/);
  assert.deepEqual(body.typography.families.sans.value, ["Parkinsans", "system-ui", "sans-serif"]);
  assert.deepEqual(body.typography.families.mono.value, ["JetBrains Mono", "ui-monospace", "monospace"]);
  assert.equal(body.radius.lg.value, "20px");
  assert.equal(body.motion.durations.fast.value, "150ms");
  assert.deepEqual(body.motion.easing.standard.value, [0.2, 0, 0, 1]);
  assert.match(body.motion.easing.standard.source, /proposed/);
});

test("internal sand/rausch aliases never leave the server", async () => {
  const { text } = await call(await connect(), "tandem_get_design_tokens");
  assert.doesNotMatch(text, /sand|rausch/i);
});

test("a single group can be requested", async () => {
  const { body } = await call(await connect(), "tandem_get_design_tokens", { group: "radius" });
  assert.deepEqual(Object.keys(body).sort(), ["radius", "source", "usage"]);
  assert.equal(body.radius.pill.value, "999px");
});

test("tandem_get_component lists the 9 primitives", async () => {
  const { body } = await call(await connect(), "tandem_get_component");
  assert.deepEqual(body.components.map((c: { name: string }) => c.name),
    ["button", "card", "search-pill", "chip", "badge", "input", "avatar", "select", "empty-state"]);
});

test("tandem_get_component returns an AST blueprint with source", async () => {
  const { body } = await call(await connect(), "tandem_get_component", { name: "button" });
  assert.equal(body.props.interface, "ButtonProps");
  assert.ok(body.props.members.some((m: { name: string; default?: string }) => m.name === "variant" && m.default === '"primary"'));
  assert.equal(body.tree[0].tag, "button");
  assert.ok(body.tokens.includes("--color-accent"));
  assert.match(body.source, /export function Button/);
  assert.match(body.css, /\.cn-button \{/);
});

test("unknown component names are rejected by the schema", async () => {
  const res = await call(await connect(), "tandem_get_component", { name: "carousel" });
  assert.equal(res.isError, true);
  assert.match(res.text, /button|Invalid/);
});
