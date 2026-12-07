// Run against a disposable migrated PostgreSQL database, Tandem web, and two
// instances of the event gateway. Set TANDEM_S06_TEST_DATABASE_URL (fixture
// owner), TANDEM_S06_TEST_WEB_ORIGIN, and TANDEM_S06_TEST_WAKE_URLS (CSV).
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import pg from "pg";
import { WebSocket } from "ws";

const workspace = "02000000-0000-4000-8000-000000000001";
const repo = "02000000-0000-4000-8000-000000000021";
const alice = "s02-projection-alice";
const bob = "s02-projection-bob";
const holder = "s02-projection-publisher-only";

type Claim = {
  repo_id: string; session_id: string; task_id: string;
  expected_generation: string | null; ttl_seconds: number;
};

type Listener = { socket: WebSocket; token: string; messages: string[] };

function nextWake(listener: Listener): Promise<void> {
  return once(listener.socket, "message", { signal: AbortSignal.timeout(7_000) }).then(([frame]) => {
    assert.equal(frame.toString(), '{"type":"wake"}');
  });
}

async function listen(t: TestContext, url: string, token: string): Promise<Listener> {
  const socket = new WebSocket(url, { headers: { authorization: `Bearer ${token}` } });
  t.after(() => socket.terminate());
  const messages: string[] = [];
  socket.on("message", (frame) => messages.push(frame.toString()));
  const listener = { socket, token, messages };
  await Promise.all([once(socket, "open", { signal: AbortSignal.timeout(7_000) }), nextWake(listener)]);
  return listener;
}

test("opaque wake-ups and advisory presence on two gateways", { timeout: 180_000 }, async (t) => {
  const db = new pg.Client({ connectionString: process.env.TANDEM_S06_TEST_DATABASE_URL });
  const web = new URL("/api/parallax/v1/", process.env.TANDEM_S06_TEST_WEB_ORIGIN);
  const urls = (process.env.TANDEM_S06_TEST_WAKE_URLS ?? "").split(",");
  assert.equal(urls.length, 2);
  assert.notEqual(urls[0], urls[1]);
  await db.connect();
  t.after(() => db.end());
  await db.query(await readFile(new URL("../../../../db/tests/parallax_projection_fixtures.sql", import.meta.url), "utf8"));
  await db.query("UPDATE api_token SET scopes = scopes || '{parallax:publish}'::text[] WHERE hash = sha256(convert_to($1, 'UTF8'))", [bob]);

  async function request(path: string, token: string, status: number, method = "GET", body?: object) {
    const reply = await fetch(new URL(path, web), {
      method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: body ? JSON.stringify(body) : undefined,
    });
    const value = await reply.json();
    assert.equal(reply.status, status, JSON.stringify(value));
    return value;
  }
  const active = (token: string, scope = repo, status = 200) => request("claims?repo_id=" + scope, token, status);
  const write = (claim: Claim, token = holder, status = 200) => request("claims", token, status, "PUT", claim);

  const forbidden = new WebSocket(urls[0], { headers: { authorization: `Bearer ${holder}` } });
  t.after(() => forbidden.terminate());
  const [denial] = await once(forbidden, "error", { signal: AbortSignal.timeout(7_000) });
  assert.match(denial.message, /401/);

  const task = randomUUID();
  const claims = [randomUUID(), randomUUID()].map((session_id): Claim => ({
    repo_id: repo, session_id, task_id: task, expected_generation: null, ttl_seconds: 300,
  }));
  for (const claim of claims) claim.expected_generation = (await write(claim)).generation;
  assert.equal((await active(alice)).claims.length, 2, "two sessions can have presence on the same task");
  await active("s02-projection-other", repo, 404);
  await write({ ...claims[0], expected_generation: null }, holder, 409);
  assert.equal((await write(claims[0], bob, 409)).error, "claim_unavailable");

  const watchers = await Promise.all(urls.flatMap((url) => [listen(t, url, alice), listen(t, url, bob)]));
  const outsider = await listen(t, urls[0], "s02-projection-other");
  const outsidersBefore = outsider.messages.length;

  // A committed publication operation uses the same dedicated wake path.
  const original = await request("snapshot", alice, 200);
  const ticket = await request("ops/ticket", holder, 201, "POST", { scope: repo });
  const publicationWakes = watchers.map(nextWake);
  const mutation = await request("ops", holder, 200, "POST", {
    operation_id: ticket.operation_id, scope: repo, object_type: "source", object_id: randomUUID(),
    action: "register_source", protocol_version: 1, expected_version: null, depends_on: [], payload: {},
  });
  assert.equal(mutation.result, "applied");
  await Promise.all(publicationWakes);
  await request("feed?cursor=" + encodeURIComponent(original.watermark), alice, 409);
  assert.ok((await request("snapshot", alice, 200)).projections.length > 0);

  // One online update per observed wake, alternating between two active
  // sessions, measured through the real HTTP pull on all four sockets.
  const updates = 40;
  const samples: number[] = [];
  const started = performance.now();
  for (let i = 0; i < updates; i++) {
    const claim = claims[i % claims.length];
    const waits = watchers.map(nextWake);
    const began = performance.now();
    const changed = await write(claim);
    claim.expected_generation = changed.generation;
    await Promise.all(watchers.map(async (listener, index) => {
      await waits[index];
      const view = await active(listener.token);
      const seen = view.claims.find((entry: { session_id: string }) => entry.session_id === claim.session_id);
      assert.equal(seen?.generation, changed.generation);
      samples.push(performance.now() - began);
    }));
  }
  const elapsed = (performance.now() - started) / 1000;
  samples.sort((a, b) => a - b);
  const timely = samples.filter((sample) => sample <= 5000).length;
  const p95 = samples[Math.ceil(samples.length * 0.95) - 1];
  assert.ok(timely / samples.length >= 0.95);
  console.log(JSON.stringify({ updates, observers: watchers.length, gateways: urls.length,
    updatesPerSecond: Number((updates / elapsed).toFixed(2)), samples: samples.length, timely,
    p95Ms: Math.round(p95), maxMs: Math.round(samples[samples.length - 1]) }));

  const expiring = { ...claims[0], session_id: randomUUID(), expected_generation: null, ttl_seconds: 2 };
  const claimWakes = watchers.map(nextWake);
  const ephemeral = await write(expiring);
  await Promise.all(claimWakes);
  assert.ok((await active(alice)).claims.some((entry: { session_id: string }) => entry.session_id === expiring.session_id));
  await Promise.all(watchers.map(nextWake));
  assert.ok(!(await active(alice)).claims.some((entry: { session_id: string }) => entry.session_id === expiring.session_id));
  const historical = await db.query("SELECT generation::text FROM parallax.advisory_claim WHERE session_id = $1",
    [expiring.session_id]);
  assert.equal(historical.rows[0].generation, ephemeral.generation);

  async function revoke(token: string, sql: string, params: string[]) {
    const revoked = watchers.filter((listener) => listener.token === token);
    const remaining = watchers.filter((listener) => listener.token !== token && listener.socket.readyState === WebSocket.OPEN);
    const counts = revoked.map((listener) => listener.messages.length);
    const closed = revoked.map((listener) => once(listener.socket, "close", { signal: AbortSignal.timeout(7_000) }));
    const delivered = remaining.map(nextWake);
    await db.query("BEGIN");
    try {
      await db.query(sql, params);
      await db.query("UPDATE parallax.workspace_state SET feed_head = feed_head + 1 WHERE workspace_id = $1", [workspace]);
      await db.query(`INSERT INTO parallax.feed (workspace_id, seq, kind)
        SELECT workspace_id, feed_head, 'access_changed' FROM parallax.workspace_state WHERE workspace_id = $1`, [workspace]);
      await db.query("COMMIT");
    } catch (error) {
      await db.query("ROLLBACK");
      throw error;
    }
    for (const [code] of await Promise.all(closed)) assert.equal(code, 1008);
    await Promise.all(delivered);
    assert.deepEqual(revoked.map((listener) => listener.messages.length), counts);
  }

  await revoke(alice, "DELETE FROM membership WHERE workspace_id = $1 AND principal_id = $2",
    [workspace, "02000000-0000-4000-8000-000000000012"]);
  await revoke(bob, "UPDATE api_token SET scopes = array_remove(scopes, 'parallax:read') WHERE hash = sha256(convert_to($1, 'UTF8'))", [bob]);
  await delay(550);
  assert.equal(outsider.messages.length, outsidersBefore);
  const { rows: [events] } = await db.query(
    "SELECT count(*)::int AS count, bool_and(payload = '{}'::jsonb) AS opaque FROM event WHERE workspace_id = $1 AND type = 'parallax.wake'",
    [workspace],
  );
  assert.ok(events.count >= updates && events.opaque);
});
