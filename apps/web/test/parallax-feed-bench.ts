// Run with the same disposable database URLs as parallax-feed.test.ts.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { apply, connect, expectApplied, sourceOperation, ticket, window, workspace, type Db, type Operation } from "./parallax-feed-fixture.ts";

const repetitions = 2;
const samples = 800;
const concurrencies = [1, 2, 4, 8, 16, 32];
const clients: Db[] = [];
try {
  const owner = await connect("owner");
  clients.push(owner);
  const web = await connect("web");
  clients.push(web);
  const { rows: [settings] } = await owner.query(
    "SELECT version(), current_setting('fsync') AS fsync, current_setting('synchronous_commit') AS synchronous_commit",
  );
  console.log(JSON.stringify({ workload: "distinct two-field publication submissions", samples, repetitions, ...settings }));
  for (const concurrency of concurrencies) {
    const workers: Db[] = [];
    for (let index = 0; index < concurrency; index++) {
      const worker = await connect("web");
      clients.push(worker);
      workers.push(worker);
    }
    for (let run = 1; run <= repetitions; run++) {
      const scope = await workspace(owner);
      const source = await sourceOperation(web, scope);
      expectApplied(await apply(web, scope, source));
      const requests: Operation[] = [];
      for (let index = 0; index < samples + concurrency; index++) {
        requests.push({
          operation_id: await ticket(web, scope), scope: scope.repo, object_id: randomUUID(),
          object_type: "publication", action: "submit", expected_version: null, protocol_version: 1,
          depends_on: [],
          payload: {
            source_id: source.object_id, source_generation: 0, revision_id: randomUUID(), preview_confirmed: true,
            projection: { title: "Feed benchmark", conclusion: "A reviewable result." }, dependencies: [],
          },
        });
      }
      const warm = requests.splice(0, concurrency);
      await Promise.all(workers.map(async (worker, index) => expectApplied(await apply(worker, scope, warm[index]))));

      const durations: number[] = [];
      const start = performance.now();
      await Promise.all(workers.map(async (worker, index) => {
        for (let position = index; position < requests.length; position += concurrency) {
          const began = performance.now();
          expectApplied(await apply(worker, scope, requests[position]));
          durations.push(performance.now() - began);
        }
      }));
      const seconds = (performance.now() - start) / 1000;
      durations.sort((left, right) => left - right);
      const expected = 1 + concurrency + samples;
      assert.equal((await window(owner, scope, "0", 1)).head, String(expected));
      const { rows: [counts] } = await owner.query(
        `SELECT (SELECT count(*) FROM parallax.operation_receipt WHERE workspace_id = $1)::int AS receipts,
                (SELECT count(*) FROM parallax.feed WHERE workspace_id = $1)::int AS feed`, [scope.id],
      );
      assert.deepEqual(counts, { receipts: expected, feed: expected });
      console.log(JSON.stringify({
        concurrency, run, operationsPerSecond: Math.round(samples / seconds),
        p95Milliseconds: Number(durations[Math.ceil(samples * 0.95) - 1].toFixed(2)),
      }));
    }
    await Promise.all(workers.map((worker) => worker.end()));
    clients.splice(clients.length - workers.length, workers.length);
  }
} finally {
  await Promise.all(clients.map((client) => client.end()));
}
