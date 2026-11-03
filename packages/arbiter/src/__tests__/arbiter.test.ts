import { test } from "node:test";
import assert from "node:assert/strict";
import { CnpArbiter } from "../arbiter.ts";
import type { AuctionBidFrame, AuctionCFPFrame, AuctionAwardFrame, AuctionRejectionFrame } from "@tandem/events";

test("arbiter executes sub-200ms auction, awards highest score, and rejects others", async () => {
  const arbiter = new CnpArbiter({
    defaultAuctionWindowMs: 50, // Rapid sub-200ms auction window
  });

  const emittedCFPs: AuctionCFPFrame[] = [];
  const emittedAwards: AuctionAwardFrame[] = [];
  const emittedRejections: AuctionRejectionFrame[] = [];

  arbiter.on("auction_cfp", (cfp) => emittedCFPs.push(cfp));
  arbiter.on("auction_award", (award) => emittedAwards.push(award));
  arbiter.on("auction_rejection", (rej) => emittedRejections.push(rej));

  // Run auction in background promise
  const auctionPromise = arbiter.runAuction({
    taskId: "task_e2e_01",
    repoId: "00000000-0000-0000-0000-000000000001",
    workspaceId: "00000000-0000-0000-0000-000000000002",
    baseCommit: "abc123sha",
    auctionWindowMs: 60,
    requirements: {
      required_capabilities: ["tree-sitter"],
      minimum_free_memory_bytes: 1024 * 1024 * 1024,
    },
  });

  // Wait for CFP to be broadcast
  while (emittedCFPs.length === 0) {
    await new Promise((r) => setTimeout(r, 5));
  }
  const activeCfp = emittedCFPs[0];
  assert.equal(activeCfp.task_id, "task_e2e_01");

  // Node 1: Fast node, high idle CPU, low latency, low cost
  const bid1: AuctionBidFrame = {
    type: "auction.bid",
    cfp_id: activeCfp.cfp_id,
    task_id: "task_e2e_01",
    node_id: "node_winner_fast",
    agent_id: "agent_antigravity",
    timestamp: Date.now(),
    metrics: {
      round_trip_latency_ms: 10,
      available_memory_bytes: 8 * 1024 * 1024 * 1024,
      cpu_idle_pct: 90,
      gpu_idle_pct: 80,
      cost_per_task_usd: 0.005,
      capabilities: ["tree-sitter", "rust"],
    },
  };

  // Node 2: Slower node, higher latency, higher cost
  const bid2: AuctionBidFrame = {
    type: "auction.bid",
    cfp_id: activeCfp.cfp_id,
    task_id: "task_e2e_01",
    node_id: "node_loser_slow",
    agent_id: "agent_claude",
    timestamp: Date.now(),
    metrics: {
      round_trip_latency_ms: 150,
      available_memory_bytes: 2 * 1024 * 1024 * 1024,
      cpu_idle_pct: 30,
      gpu_idle_pct: 0,
      cost_per_task_usd: 0.08,
      capabilities: ["tree-sitter"],
    },
  };

  arbiter.submitBid(bid1);
  arbiter.submitBid(bid2);

  const result = await auctionPromise;
  assert.equal(result.awarded, true);
  assert.equal(result.totalBidsReceived, 2);
  assert.ok(result.durationMs >= 60 && result.durationMs < 200, `Auction took ${result.durationMs}ms`);

  // Verify award
  assert.ok(result.award);
  assert.equal(result.award.node_id, "node_winner_fast");
  assert.equal(result.award.agent_id, "agent_antigravity");
  assert.equal(result.award.staging_ref, "refs/tandem/agents/agent_antigravity/task_e2e_01");
  assert.ok(result.award.lease_token.startsWith("tdm_lease_"));

  // Verify rejection for Node 2
  assert.equal(result.rejections.length, 1);
  assert.equal(result.rejections[0].node_id, "node_loser_slow");
  assert.equal(result.rejections[0].reason, "HIGHER_SCORE_SELECTED");
  assert.ok(result.rejections[0].winning_score! > result.rejections[0].score!);

  // Verify events emitted
  assert.equal(emittedAwards.length, 1);
  assert.equal(emittedAwards[0].node_id, "node_winner_fast");
  assert.equal(emittedRejections.length, 1);
  assert.equal(emittedRejections[0].node_id, "node_loser_slow");
});

test("arbiter invokes lease acquirer and incorporates entity lease token on award", async () => {
  let leaseAcquired = false;
  let passedParams: any = null;

  const mockLeaseAcquirer = async (params: any) => {
    leaseAcquired = true;
    passedParams = params;
    return {
      granted: true,
      leaseId: "00000000-1111-2222-3333-444444444444",
      fencingToken: 42,
      expiresAt: new Date(Date.now() + 300000).toISOString(),
    };
  };

  const arbiter = new CnpArbiter({
    defaultAuctionWindowMs: 40,
    leaseAcquirer: mockLeaseAcquirer,
  });

  arbiter.once("auction_cfp", (cfp) => {
    arbiter.submitBid({
      type: "auction.bid",
      cfp_id: cfp.cfp_id,
      task_id: "task_lease_01",
      node_id: "node_leased_agent",
      agent_id: "agent_ag_01",
      timestamp: Date.now(),
      metrics: {
        round_trip_latency_ms: 10,
        available_memory_bytes: 4 * 1024 * 1024 * 1024,
        cpu_idle_pct: 85,
        gpu_idle_pct: 0,
        cost_per_task_usd: 0.01,
      },
    });
  });

  const auctionPromise = arbiter.runAuction({
    taskId: "task_lease_01",
    repoId: "00000000-0000-0000-0000-000000000001",
    workspaceId: "00000000-0000-0000-0000-000000000002",
    baseCommit: "base123sha",
    requirements: {
      entity_keys: ["ts:src/index.ts#function:handler"],
      minimum_free_memory_bytes: 512 * 1024 * 1024,
    },
  });

  const result = await auctionPromise;
  assert.equal(result.awarded, true);
  assert.equal(leaseAcquired, true);
  assert.deepEqual(passedParams.entityKeys, ["ts:src/index.ts#function:handler"]);
  assert.equal(passedParams.holderId, "agent_ag_01");
  assert.equal(result.award?.lease_token, "tdm_lease_00000000-1111-2222-3333-444444444444");
});

test("arbiter gracefully handles empty bids when timeout expires", async () => {
  const arbiter = new CnpArbiter({ defaultAuctionWindowMs: 30 });
  const result = await arbiter.runAuction({
    taskId: "task_empty_01",
    repoId: "00000000-0000-0000-0000-000000000001",
    workspaceId: "00000000-0000-0000-0000-000000000002",
    baseCommit: "base123sha",
  });

  assert.equal(result.awarded, false);
  assert.equal(result.reason, "NO_BIDS_RECEIVED");
  assert.equal(result.totalBidsReceived, 0);
});
