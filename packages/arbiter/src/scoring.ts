/**
 * Contract Net Protocol (CNP) Multi-Objective Utility Scoring (PLAN.md §4)
 *
 * Scoring Formula:
 *   U_i = 0.35 * D_i + 0.35 * H_i + 0.15 * (1 - L_norm) + 0.15 * (1 - C_norm)
 *
 * Where:
 *   D_i: Device suitability / capability score in [0, 1]
 *   H_i: Health / host availability score in [0, 1]
 *   L_norm: Normalized network latency in [0, 1] (rewards low latency)
 *   C_norm: Normalized compute cost in [0, 1] (rewards low cost)
 */

import type { AuctionBidFrame, AuctionCFPFrame } from "@tandem/events";

export interface ProposalScore {
  node_id: string;
  total_utility: number; // U_i in [0, 1]
  breakdown: {
    device_suitability: number; // D_i
    host_health: number;        // H_i
    latency_score: number;      // 1 - L_norm
    cost_score: number;         // 1 - C_norm
  };
  qualified: boolean;
  disqualification_reason?: "REQUIREMENTS_NOT_MET" | "INSUFFICIENT_MEMORY";
}

export interface ScoringWeights {
  weight_device: number;  // 0.35
  weight_health: number;  // 0.35
  weight_latency: number; // 0.15
  weight_cost: number;    // 0.15
}

export const DEFAULT_WEIGHTS: ScoringWeights = {
  weight_device: 0.35,
  weight_health: 0.35,
  weight_latency: 0.15,
  weight_cost: 0.15,
};

/**
 * Computes multi-objective utility score for a given bid against CFP requirements.
 */
export function scoreProposal(
  cfp: AuctionCFPFrame,
  bid: AuctionBidFrame,
  options: {
    maxObservedLatencyMs?: number;
    maxObservedCostUsd?: number;
    weights?: ScoringWeights;
  } = {}
): ProposalScore {
  const weights = options.weights ?? DEFAULT_WEIGHTS;
  const reqs = cfp.requirements ?? {};
  const metrics = bid.metrics;

  // 1. Check Hard Eligibility Constraints
  const minMemory = reqs.minimum_free_memory_bytes ?? 512 * 1024 * 1024; // 512MB default
  if (metrics.available_memory_bytes < minMemory) {
    return {
      node_id: bid.node_id,
      total_utility: 0,
      breakdown: { device_suitability: 0, host_health: 0, latency_score: 0, cost_score: 0 },
      qualified: false,
      disqualification_reason: "INSUFFICIENT_MEMORY",
    };
  }

  const requiredCaps = reqs.required_capabilities ?? [];
  const nodeCaps = new Set(metrics.capabilities ?? []);
  for (const cap of requiredCaps) {
    if (!nodeCaps.has(cap)) {
      return {
        node_id: bid.node_id,
        total_utility: 0,
        breakdown: { device_suitability: 0, host_health: 0, latency_score: 0, cost_score: 0 },
        qualified: false,
        disqualification_reason: "REQUIREMENTS_NOT_MET",
      };
    }
  }

  // 2. Compute D_i (Device Suitability in [0, 1])
  let deviceSuitability = 1.0;
  if (reqs.preferred_models && reqs.preferred_models.length > 0) {
    const hasPreferredModel = metrics.local_model_loaded &&
      reqs.preferred_models.includes(metrics.local_model_loaded);
    deviceSuitability = hasPreferredModel ? 1.0 : 0.6;
  }
  if (reqs.estimated_compute_intensity === "high" && (metrics.gpu_idle_pct ?? 0) > 20) {
    deviceSuitability = Math.min(1.0, deviceSuitability + 0.1);
  }
  deviceSuitability = Math.max(0, Math.min(1, deviceSuitability));

  // 3. Compute H_i (Host Health / Availability in [0, 1])
  const cpuIdleFactor = Math.max(0, Math.min(1, (metrics.cpu_idle_pct ?? 50) / 100));
  const memoryHeadroom = Math.max(0, Math.min(1, metrics.available_memory_bytes / (minMemory * 2)));
  const hostHealth = Math.max(0, Math.min(1, 0.5 * cpuIdleFactor + 0.5 * memoryHeadroom));

  // 4. Compute L_norm and Latency Score (1 - L_norm)
  const maxLatency = Math.max(options.maxObservedLatencyMs ?? 200, 200);
  const rawLatency = Math.max(0, metrics.round_trip_latency_ms);
  const lNorm = Math.min(1.0, rawLatency / maxLatency);
  const latencyScore = Math.max(0, Math.min(1, 1 - lNorm));

  // 5. Compute C_norm and Cost Score (1 - C_norm)
  const maxCost = Math.max(options.maxObservedCostUsd ?? 0.1, 0.05);
  const rawCost = Math.max(0, metrics.cost_per_task_usd);
  const cNorm = Math.min(1.0, rawCost / maxCost);
  const costScore = Math.max(0, Math.min(1, 1 - cNorm));

  // 6. Aggregate Total Utility U_i
  const totalUtility =
    weights.weight_device * deviceSuitability +
    weights.weight_health * hostHealth +
    weights.weight_latency * latencyScore +
    weights.weight_cost * costScore;

  // Round to 4 decimal places for stable float comparisons
  const roundedUtility = Math.round(totalUtility * 10000) / 10000;

  return {
    node_id: bid.node_id,
    total_utility: roundedUtility,
    breakdown: {
      device_suitability: deviceSuitability,
      host_health: hostHealth,
      latency_score: latencyScore,
      cost_score: costScore,
    },
    qualified: true,
  };
}
