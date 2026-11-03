/**
 * Tandem Contract Net Protocol (CNP) Schemas
 * Used for rapid sub-200ms task auctioning and lease awards.
 */

export interface CnpCfp {
  type: "CNP_CFP";
  cfp_id: string;
  task_id: string;
  repo_id: string;
  workspace_id: string;
  base_commit: string;
  timestamp: number;
  auction_window_ms: number; // e.g. 150ms
  requirements: {
    required_capabilities: string[];
    minimum_free_memory_bytes?: number;
    preferred_models?: string[];
    estimated_compute_intensity?: "low" | "medium" | "high";
    timeout_ms: number;
  };
}

export interface CnpProposal {
  type: "CNP_PROPOSAL";
  cfp_id: string;
  task_id: string;
  node_id: string;
  timestamp: number;
  metrics: {
    round_trip_latency_ms: number;
    available_memory_bytes: number;
    cpu_idle_pct: number;
    gpu_idle_pct: number;
    local_model_loaded?: string | null;
    cost_per_task_usd: number;
  };
}

export interface CnpAward {
  type: "CNP_AWARD";
  cfp_id: string;
  task_id: string;
  node_id: string;
  lease_token: string;
  lease_ttl_ms: number;
  staging_ref: string;
  timestamp: number;
}

export interface CnpRejection {
  type: "CNP_REJECTION";
  cfp_id: string;
  task_id: string;
  node_id: string;
  reason: "HIGHER_SCORE_SELECTED" | "WINDOW_EXPIRED" | "REQUIREMENTS_NOT_MET" | "INSUFFICIENT_MEMORY";
  winning_score?: number;
  timestamp: number;
}

export type CnpMessage = CnpCfp | CnpProposal | CnpAward | CnpRejection;

// ── CNP WebSocket Wire Frames (PLAN.md §4 & §9) ──────────────────────

export interface AuctionCFPFrame {
  type: "auction.cfp" | "CNP_CFP";
  cfp_id: string;
  task_id: string;
  repo_id: string;
  workspace_id: string;
  base_commit: string;
  timestamp: number;
  auction_window_ms: number; // e.g. 150ms
  requirements: {
    required_capabilities?: string[];
    minimum_free_memory_bytes?: number;
    preferred_models?: string[];
    estimated_compute_intensity?: "low" | "medium" | "high";
    timeout_ms: number;
    entity_keys?: string[];
  };
}

export interface AuctionBidFrame {
  type: "auction.bid" | "CNP_PROPOSAL";
  cfp_id: string;
  task_id: string;
  node_id: string;
  agent_id?: string;
  timestamp: number;
  metrics: {
    round_trip_latency_ms: number;
    available_memory_bytes: number;
    cpu_idle_pct: number;
    gpu_idle_pct: number;
    local_model_loaded?: string | null;
    cost_per_task_usd: number;
    capabilities?: string[];
  };
}

export interface AuctionAwardFrame {
  type: "auction.award" | "CNP_AWARD";
  cfp_id: string;
  task_id: string;
  node_id: string;
  agent_id?: string;
  score: number;
  lease_token: string;
  lease_ttl_ms: number;
  staging_ref: string;
  timestamp: number;
}

export interface AuctionRejectionFrame {
  type: "auction.rejection" | "CNP_REJECTION";
  cfp_id: string;
  task_id: string;
  node_id: string;
  agent_id?: string;
  reason: "HIGHER_SCORE_SELECTED" | "WINDOW_EXPIRED" | "REQUIREMENTS_NOT_MET" | "INSUFFICIENT_MEMORY";
  score?: number;
  winning_score?: number;
  timestamp: number;
}

export type AuctionFrame =
  | AuctionCFPFrame
  | AuctionBidFrame
  | AuctionAwardFrame
  | AuctionRejectionFrame;
