import { test } from "node:test";
import assert from "node:assert/strict";
import {
  applyAuctionFrame, isAuctionFrame,
  applyEvent, applyMergeRows, applyTelemetry, emptyState, layoutDag, liveNodes, platformOf, type Envelope,
} from "../lib/mission.ts";

let seq = 0;
const ev = (type: string, payload: Record<string, unknown>): Envelope => ({
  seq: ++seq, stream: "s", type, actor_id: "a", payload, occurred_at: new Date(1_800_000_000_000 + seq).toISOString(),
});

test("CNP auction lifecycle: CFP -> bidding -> awarded -> completed", () => {
  const s = emptyState();
  applyEvent(s, ev("task.created", { task_id: "t1", title: "Add lease tools" }));
  assert.equal(s.tasks.t1.stage, "pending");
  applyEvent(s, ev("cnp.cfp_broadcast", { task_id: "t1", cfp_id: "c1" }));
  assert.equal(s.tasks.t1.stage, "cfp");
  applyEvent(s, ev("cnp.proposal_submitted", { task_id: "t1", node_id: "mbp" }));
  applyEvent(s, ev("cnp.proposal_submitted", { task_id: "t1", node_id: "win" }));
  assert.equal(s.tasks.t1.stage, "bidding");
  assert.equal(s.tasks.t1.proposals, 2);
  applyEvent(s, ev("cnp.contract_awarded", { task_id: "t1", node_id: "mbp" }));
  assert.deepEqual([s.tasks.t1.stage, s.tasks.t1.winner], ["awarded", "mbp"]);
  applyEvent(s, ev("cnp.proposal_submitted", { task_id: "t1", node_id: "late" }));
  assert.equal(s.tasks.t1.stage, "awarded", "a late bid never moves the task backwards");
  applyEvent(s, ev("task.completed", { task_id: "t1" }));
  assert.equal(s.tasks.t1.stage, "completed");
});

test("merge queue lifecycle from events, including violations and conflicts", () => {
  const s = emptyState();
  const base = { merge_request_id: 5, ref: "refs/tandem/agents/abc/task-1", sha: "a".repeat(40), principal_id: "abc" };
  applyEvent(s, ev("merge.queued", base));
  applyEvent(s, ev("verification.started", base));
  assert.equal(s.merges[5].status, "running");
  applyEvent(s, ev("merge.completed", { ...base, status: "merged", result: { stage: "advance" } }));
  assert.equal(s.merges[5].status, "merged");

  const bad = { ...base, merge_request_id: 6 };
  applyEvent(s, ev("merge.queued", bad));
  applyEvent(s, ev("compliance.violation", { ...bad, violation: { rule: "raw-color", file: "x.tsx", line: 1 } }));
  applyEvent(s, ev("merge.rejected", { ...bad, status: "rejected_compliance", result: { stage: "compliance" } }));
  assert.deepEqual([s.merges[6].status, s.merges[6].violations], ["rejected_compliance", 1]);

  const c = { ...base, merge_request_id: 7 };
  applyEvent(s, ev("merge.conflict", { ...c, status: "conflict", result: { conflicts: [{ entity_key: "ts:src/m.ts#function:one" }] } }));
  assert.equal(s.merges[7].detail, "ts:src/m.ts#function:one");
  assert.equal(s.feed[0].summary, `conflict on ${"a".repeat(7)}`);
});

test("snapshot rows seed the queue and replayed events are ignored", () => {
  const s = applyMergeRows(emptyState(), [{ id: 9, ref: "r", sha: "b".repeat(40), principal_id: "p", status: "queued", created_at: "x" }]);
  assert.equal(s.merges[9].status, "queued");
  const e = ev("merge.completed", { merge_request_id: 9, status: "merged" });
  applyEvent(s, e);
  const feedLen = s.feed.length;
  applyEvent(s, e);
  assert.equal(s.feed.length, feedLen, "same seq twice is a no-op");
});

test("telemetry: platform grouping and staleness", () => {
  const s = emptyState();
  applyTelemetry(s, { node_id: "mbp", os: "darwin", arch: "arm64", cpu: { utilization_percent: 140 }, memory: { utilization_percent: 50 } }, 1000);
  applyTelemetry(s, { node_id: "win", os: "win32", arch: "x64", cpu: { utilization_percent: 10 }, memory: { utilization_percent: 20 } }, 1000);
  assert.equal(s.nodes.mbp.cpu, 100, "clamped");
  assert.deepEqual(liveNodes(s, 2000).map((n) => platformOf(n.os)), ["mac", "windows"]);
  assert.deepEqual(liveNodes(s, 1000 + 16_000), [], "stale nodes drop out");
});

test("DAG layout by dependency depth, robust to cycles and unknown deps", () => {
  const t = (id: string, dependsOn: string[] = []) => ({ id, title: id, dependsOn, stage: "pending" as const, proposals: 0, updatedAt: "" });
  const { columns, edges } = layoutDag([t("a"), t("b", ["a"]), t("c", ["a"]), t("d", ["b", "c", "ghost"])]);
  assert.deepEqual(columns.map((col) => col.map((x) => x.id)), [["a"], ["b", "c"], ["d"]]);
  assert.equal(edges.length, 4);
  const cyclic = layoutDag([t("x", ["y"]), t("y", ["x"])]);
  assert.equal(cyclic.columns.flat().length, 2, "cycles don't hang or drop tasks");
});

test("token churn stays out of the feed; workspace activity is in it", () => {
  const s = emptyState();
  applyEvent(s, ev("auth.token_issued", { token_id: "x" }));
  assert.equal(s.feed.length, 0);
  applyEvent(s, ev("git.ref.updated", { ref: "refs/heads/main", new_oid: "1e3e174e9d" }));
  assert.equal(s.feed[0].summary, "pushed 1e3e174 to main");
  applyEvent(s, ev("repo.created", { name: "test-one" }));
  assert.equal(s.feed[0].summary, "created repository test-one");
});

test("live arbiter frames drive the same stages, once per frame", () => {
  const s = emptyState();
  const cfp = { type: "auction.cfp", cfp_id: "c9", task_id: "t9", workspace_id: "w", timestamp: 1 };
  const bid = { type: "auction.bid", cfp_id: "c9", task_id: "t9", node_id: "mbp", timestamp: 2 };
  assert.ok(isAuctionFrame(cfp) && !isAuctionFrame({ type: "merge.completed", seq: 3 }));
  applyAuctionFrame(s, cfp);
  applyAuctionFrame(s, bid);
  applyAuctionFrame(s, bid); // the wrapped copy of the same frame
  assert.deepEqual([s.tasks.t9.stage, s.tasks.t9.proposals], ["bidding", 1]);
  applyAuctionFrame(s, { type: "CNP_AWARD", cfp_id: "c9", task_id: "t9", node_id: "mbp", timestamp: 3 });
  assert.deepEqual([s.tasks.t9.stage, s.tasks.t9.winner], ["awarded", "mbp"]);
});
