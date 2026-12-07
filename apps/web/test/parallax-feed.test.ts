// Run on a disposable migrated database with the owner and real tandem_web logins.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { apply, connect, expectApplied, sourceOperation, window, workspace, type Db } from "./parallax-feed-fixture.ts";

async function connections(t: TestContext) {
  const channels: Db[] = [];
  t.after(async () => { await Promise.all(channels.map((channel) => channel.end())); });
  const open = async (role: "owner" | "web") => {
    const channel = await connect(role);
    channels.push(channel);
    return channel;
  };
  const owner = await open("owner");
  const first = await open("web"), next = await open("web");
  const [{ rows: [firstBackend] }, { rows: [nextBackend] }] = await Promise.all([
    first.query<{ pid: number }>("SELECT pg_backend_pid() AS pid"),
    next.query<{ pid: number }>("SELECT pg_backend_pid() AS pid"),
  ]);
  return { owner, reader: await open("owner"), first, next, firstPid: firstBackend.pid,
    nextPid: nextBackend.pid, other: await open("web") };
}

async function expectBlocked(owner: Db, waiter: number, holder: number) {
  const until = performance.now() + 5_000;
  while (performance.now() < until) {
    const { rows: [row] } = await owner.query("SELECT $1 = ANY(pg_blocking_pids($2)) AS blocked", [
      holder, waiter,
    ]);
    if (row.blocked) return;
    await delay(15);
  }
  assert.fail("The later operation never waited for the first workspace writer.");
}

test("a later commit cannot overtake the earlier feed position or its dependency", { timeout: 25_000 }, async (t) => {
  const { owner, reader, first, next, firstPid, nextPid, other } = await connections(t);
  const alpha = await workspace(owner), beta = await workspace(owner);
  const initial = await sourceOperation(first, alpha);
  const dependent = await sourceOperation(next, alpha, [initial.operation_id]);
  const contender = await sourceOperation(next, alpha);
  const independent = await sourceOperation(other, beta);

  assert.deepEqual(await apply(next, alpha, dependent), { error: "dependency_pending" });
  assert.deepEqual(await window(owner, alpha), { head: "0", scanned_through: "0", entries: [] });
  await first.query("BEGIN");
  const receipt = await apply(first, alpha, initial);
  expectApplied(receipt);
  const later = apply(next, alpha, contender);
  void later.catch(() => {});
  await expectBlocked(owner, nextPid, firstPid);

  await reader.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
  const old = await window(reader, alpha, "0", 1);
  assert.deepEqual(old, { head: "0", scanned_through: "0", entries: [] });
  expectApplied(await apply(other, beta, independent));
  assert.equal((await window(owner, beta)).head, "1");
  assert.equal((await window(owner, alpha)).head, "0");

  await first.query("COMMIT");
  expectApplied(await later);
  expectApplied(await apply(next, alpha, dependent));
  assert.deepEqual(await window(reader, alpha), old);
  await reader.query("COMMIT");
  const page1 = await window(reader, alpha, old.scanned_through, 1);
  assert.equal(page1.head, "3");
  assert.deepEqual(page1.entries.map((entry) => entry.seq), ["1"]);
  const page2 = await window(reader, alpha, page1.scanned_through, 1);
  assert.equal(page2.scanned_through, "2");
  assert.deepEqual(page2.entries.map((entry) => entry.seq), ["2"]);
  const page3 = await window(reader, alpha, page2.scanned_through, 1);
  assert.equal(page3.scanned_through, "3");
  assert.deepEqual(page3.entries.map((entry) => entry.seq), ["3"]);
  assert.deepEqual((await window(reader, alpha, page3.scanned_through)).entries, []);
  assert.deepEqual(await apply(next, alpha, initial), receipt);
  const { rows } = await owner.query(
    `SELECT feed.seq, feed.operation_id FROM parallax.feed AS feed
     JOIN parallax.operation_receipt AS receipt USING (workspace_id, operation_id)
     WHERE feed.workspace_id = $1 ORDER BY feed.seq`,
    [alpha.id],
  );
  assert.deepEqual(rows, [
    { seq: "1", operation_id: initial.operation_id },
    { seq: "2", operation_id: contender.operation_id },
    { seq: "3", operation_id: dependent.operation_id },
  ]);
});

test("rollback releases its position without leaving a receipt or satisfying a dependency", { timeout: 25_000 }, async (t) => {
  const { owner, first, next, firstPid, nextPid } = await connections(t);
  const scope = await workspace(owner);
  const abandoned = await sourceOperation(first, scope);
  const dependent = await sourceOperation(next, scope, [abandoned.operation_id]);
  const replacement = await sourceOperation(next, scope);
  await first.query("BEGIN");
  expectApplied(await apply(first, scope, abandoned));
  const later = apply(next, scope, dependent);
  void later.catch(() => {});
  await expectBlocked(owner, nextPid, firstPid);
  await first.query("ROLLBACK");
  assert.deepEqual(await later, { error: "dependency_pending" });
  assert.equal((await window(owner, scope)).head, "0");
  expectApplied(await apply(next, scope, replacement));
  const { rows } = await owner.query(
    `SELECT source_id FROM parallax.source_lineage WHERE workspace_id = $1`, [scope.id],
  );
  assert.deepEqual(rows, [{ source_id: replacement.object_id }]);
  const receipts = await owner.query(
    "SELECT operation_id FROM parallax.operation_receipt WHERE workspace_id = $1", [scope.id],
  );
  assert.deepEqual(receipts.rows, [{ operation_id: replacement.operation_id }]);
  assert.deepEqual((await window(owner, scope)).entries.map((entry) => entry.seq), ["1"]);
});

test("concurrent exact replay yields one durable receipt and feed entry", { timeout: 25_000 }, async (t) => {
  const { owner, first, next, firstPid, nextPid } = await connections(t);
  const scope = await workspace(owner);
  const operation = await sourceOperation(first, scope);
  await first.query("BEGIN");
  const before = await apply(first, scope, operation);
  expectApplied(before);
  const replay = apply(next, scope, operation);
  void replay.catch(() => {});
  await expectBlocked(owner, nextPid, firstPid);
  await first.query("COMMIT");
  assert.deepEqual(await replay, before);
  const { rows } = await owner.query(
    "SELECT operation_id FROM parallax.operation_receipt WHERE workspace_id = $1", [scope.id],
  );
  assert.deepEqual(rows, [{ operation_id: operation.operation_id }]);
  assert.deepEqual((await window(owner, scope)).entries.map((entry) => entry.seq), ["1"]);
});

test("feed guards reject skipped positions, orphan head updates, and backfilling old positions", async (t) => {
  const { owner, first } = await connections(t);
  const scope = await workspace(owner);
  const operation = await sourceOperation(first, scope);
  await assert.rejects(
    owner.query("UPDATE parallax.workspace_state SET feed_head = 2 WHERE workspace_id = $1", [scope.id]),
    { code: "23514", message: "feed head must advance by one" },
  );
  await assert.rejects(
    owner.query("UPDATE parallax.workspace_state SET feed_head = 1 WHERE workspace_id = $1", [scope.id]),
    { code: "23514", message: "feed position cannot commit without its entry" },
  );
  await assert.rejects(
    owner.query("INSERT INTO parallax.feed (workspace_id, seq, kind) VALUES ($1, 1, 'access_changed')", [scope.id]),
    { code: "23514" },
  );
  assert.equal((await window(owner, scope)).head, "0");
  expectApplied(await apply(first, scope, operation));
  // Retention can remove the old row, but cannot make its position writable again.
  await owner.query("DELETE FROM parallax.feed WHERE workspace_id = $1", [scope.id]);
  await assert.rejects(
    owner.query("INSERT INTO parallax.feed (workspace_id, seq, kind) VALUES ($1, 1, 'access_changed')", [scope.id]),
    { code: "23514" },
  );
  await assert.rejects(first.query("SELECT * FROM parallax.feed_window($1, 0, 1)", [scope.id]), { code: "42501" });
});
