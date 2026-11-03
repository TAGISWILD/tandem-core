import { test } from "node:test";
import assert from "node:assert/strict";
import { scoreProposal, DEFAULT_WEIGHTS } from "../scoring.ts";
import type { AuctionBidFrame, AuctionCFPFrame } from "@tandem/events";

test("scoring formula matches U_i = 0.35*D_i + 0.35*H_i + 0.15*(1-L_norm) + 0.15*(1-C_norm)", () => {
  const cfp: AuctionCFPFrame = {
    type: "auction.cfp",
    cfp_id: "cfp_test_1",
    task_id: "task_01",
    repo_id: "repo_01",
    workspace_id: "ws_01",
    base_commit: "commit_01",
    timestamp: Date.now(),
    auction_window_ms: 150,
    requirements: {
      required_capabilities: ["tree-sitter", "rust"],
      minimum_free_memory_bytes: 1024 * 1024 * 1024, // 1GB
      timeout_ms: 60000,
    },
  };

  const bid: AuctionBidFrame = {
    type: "auction.bid",
    cfp_id: "cfp_test_1",
    task_id: "task_01",
    node_id: "node_m3_pro",
    timestamp: Date.now(),
    metrics: {
      round_trip_latency_ms: 20, // 20ms out of 200ms -> L_norm = 0.10 -> (1 - L_norm) = 0.90
      available_memory_bytes: 2048 * 1024 * 1024, // 2GB out of 2GB -> headroom = 1.0
      cpu_idle_pct: 80, // cpu idle = 0.80 -> H_i = 0.5 * 0.8 + 0.5 * 1.0 = 0.90
      gpu_idle_pct: 50,
      cost_per_task_usd: 0.01, // 0.01 out of 0.10 -> C_norm = 0.10 -> (1 - C_norm) = 0.90
      capabilities: ["tree-sitter", "rust", "typescript"],
    },
  };

  const score = scoreProposal(cfp, bid, {
    maxObservedLatencyMs: 200,
    maxObservedCostUsd: 0.10,
  });

  assert.equal(score.qualified, true);
  assert.equal(score.breakdown.device_suitability, 1.0);
  assert.equal(score.breakdown.host_health, 0.9);
  assert.equal(score.breakdown.latency_score, 0.9);
  assert.equal(score.breakdown.cost_score, 0.9);

  // Expected:
  // 0.35 * 1.0 + 0.35 * 0.90 + 0.15 * 0.90 + 0.15 * 0.90
  // = 0.35 + 0.315 + 0.135 + 0.135 = 0.935
  assert.equal(score.total_utility, 0.935);
});

test("disqualifies proposal when node does not meet required capabilities", () => {
  const cfp: AuctionCFPFrame = {
    type: "auction.cfp",
    cfp_id: "cfp_test_2",
    task_id: "task_02",
    repo_id: "repo_01",
    workspace_id: "ws_01",
    base_commit: "commit_01",
    timestamp: Date.now(),
    auction_window_ms: 150,
    requirements: {
      required_capabilities: ["metal-gpu", "tree-sitter"],
      minimum_free_memory_bytes: 512 * 1024 * 1024,
      timeout_ms: 60000,
    },
  };

  const bid: AuctionBidFrame = {
    type: "auction.bid",
    cfp_id: "cfp_test_2",
    task_id: "task_02",
    node_id: "node_no_gpu",
    timestamp: Date.now(),
    metrics: {
      round_trip_latency_ms: 10,
      available_memory_bytes: 4096 * 1024 * 1024,
      cpu_idle_pct: 95,
      gpu_idle_pct: 0,
      cost_per_task_usd: 0.005,
      capabilities: ["tree-sitter"], // Missing metal-gpu
    },
  };

  const score = scoreProposal(cfp, bid);
  assert.equal(score.qualified, false);
  assert.equal(score.disqualification_reason, "REQUIREMENTS_NOT_MET");
  assert.equal(score.total_utility, 0);
});

test("disqualifies proposal when node has insufficient available memory", () => {
  const cfp: AuctionCFPFrame = {
    type: "auction.cfp",
    cfp_id: "cfp_test_3",
    task_id: "task_03",
    repo_id: "repo_01",
    workspace_id: "ws_01",
    base_commit: "commit_01",
    timestamp: Date.now(),
    auction_window_ms: 150,
    requirements: {
      required_capabilities: [],
      minimum_free_memory_bytes: 4 * 1024 * 1024 * 1024, // 4GB required
      timeout_ms: 60000,
    },
  };

  const bid: AuctionBidFrame = {
    type: "auction.bid",
    cfp_id: "cfp_test_3",
    task_id: "task_03",
    node_id: "node_low_ram",
    timestamp: Date.now(),
    metrics: {
      round_trip_latency_ms: 15,
      available_memory_bytes: 2 * 1024 * 1024 * 1024, // Only 2GB
      cpu_idle_pct: 90,
      gpu_idle_pct: 0,
      cost_per_task_usd: 0.01,
      capabilities: [],
    },
  };

  const score = scoreProposal(cfp, bid);
  assert.equal(score.qualified, false);
  assert.equal(score.disqualification_reason, "INSUFFICIENT_MEMORY");
  assert.equal(score.total_utility, 0);
});
