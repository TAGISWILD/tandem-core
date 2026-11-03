/**
 * Contract Net Protocol (CNP) Market Arbiter (PLAN.md §4 & §9)
 * Executes sub-200ms task auctions, collects machine bids, computes utility
 * scores, invokes entity lease claims, and broadcasts awards and rejections.
 */

import { EventEmitter } from "node:events";
import crypto from "node:crypto";
import type {
  AuctionCFPFrame,
  AuctionBidFrame,
  AuctionAwardFrame,
  AuctionRejectionFrame,
} from "@tandem/events";
import { scoreProposal, type ProposalScore, type ScoringWeights } from "./scoring.ts";

export interface TaskAuctionRequest {
  taskId: string;
  repoId: string;
  workspaceId: string;
  baseCommit: string;
  auctionWindowMs?: number; // Default: 150ms (sub-200ms loop)
  requirements?: {
    required_capabilities?: string[];
    minimum_free_memory_bytes?: number;
    preferred_models?: string[];
    estimated_compute_intensity?: "low" | "medium" | "high";
    timeout_ms?: number;
    entity_keys?: string[];
  };
}

export interface LeaseClaimResult {
  granted: boolean;
  leaseId?: string;
  fencingToken?: number;
  expiresAt?: string;
  error?: string;
}

export type LeaseAcquirer = (params: {
  repoId: string;
  entityKeys: string[];
  mode: "exclusive" | "shared";
  ttlSeconds: number;
  baseCommit: string;
  taskId: string;
  holderId: string;
}) => Promise<LeaseClaimResult>;

export interface AuctionResult {
  awarded: boolean;
  cfpId: string;
  taskId: string;
  award?: AuctionAwardFrame;
  rejections: AuctionRejectionFrame[];
  winningScore?: ProposalScore;
  totalBidsReceived: number;
  durationMs: number;
  reason?: string;
}

export interface ArbiterOptions {
  defaultAuctionWindowMs?: number;
  scoringWeights?: ScoringWeights;
  leaseAcquirer?: LeaseAcquirer;
  leaseTtlSeconds?: number;
}

export class CnpArbiter extends EventEmitter {
  private defaultAuctionWindowMs: number;
  private scoringWeights?: ScoringWeights;
  private leaseAcquirer?: LeaseAcquirer;
  private leaseTtlSeconds: number;
  private activeAuctions = new Map<string, {
    cfp: AuctionCFPFrame;
    bids: AuctionBidFrame[];
  }>();

  constructor(options: ArbiterOptions = {}) {
    super();
    this.defaultAuctionWindowMs = options.defaultAuctionWindowMs ?? 150;
    this.scoringWeights = options.scoringWeights;
    this.leaseAcquirer = options.leaseAcquirer;
    this.leaseTtlSeconds = options.leaseTtlSeconds ?? 300;
  }

  /**
   * Submits a bid into an active auction.
   */
  submitBid(bid: AuctionBidFrame): boolean {
    const auction = this.activeAuctions.get(bid.cfp_id);
    if (!auction) {
      return false; // Auction does not exist or window closed
    }
    // Record bid (prevent duplicate bids from the same node)
    const existingIndex = auction.bids.findIndex((b) => b.node_id === bid.node_id);
    if (existingIndex >= 0) {
      auction.bids[existingIndex] = bid;
    } else {
      auction.bids.push(bid);
    }
    this.emit("bid_received", bid);
    return true;
  }

  /**
   * Executes a complete sub-200ms CNP auction lifecycle.
   */
  async runAuction(request: TaskAuctionRequest): Promise<AuctionResult> {
    const startTime = Date.now();
    const cfpId = `cfp_${crypto.randomUUID()}`;
    const windowMs = request.auctionWindowMs ?? this.defaultAuctionWindowMs;

    const cfp: AuctionCFPFrame = {
      type: "auction.cfp",
      cfp_id: cfpId,
      task_id: request.taskId,
      repo_id: request.repoId,
      workspace_id: request.workspaceId,
      base_commit: request.baseCommit,
      timestamp: startTime,
      auction_window_ms: windowMs,
      requirements: {
        required_capabilities: request.requirements?.required_capabilities ?? [],
        minimum_free_memory_bytes: request.requirements?.minimum_free_memory_bytes,
        preferred_models: request.requirements?.preferred_models,
        estimated_compute_intensity: request.requirements?.estimated_compute_intensity,
        timeout_ms: request.requirements?.timeout_ms ?? 300000,
        entity_keys: request.requirements?.entity_keys ?? [],
      },
    };

    const auctionData = { cfp, bids: [] as AuctionBidFrame[] };
    this.activeAuctions.set(cfpId, auctionData);

    // Broadcast CFP over event fabric
    this.emit("auction_cfp", cfp);

    // Wait for the auction window to close (sub-200ms timer)
    await new Promise((resolve) => setTimeout(resolve, windowMs));

    // Close auction window
    this.activeAuctions.delete(cfpId);
    const bids = auctionData.bids;
    const rejections: AuctionRejectionFrame[] = [];

    if (bids.length === 0) {
      return {
        awarded: false,
        cfpId,
        taskId: request.taskId,
        rejections: [],
        totalBidsReceived: 0,
        durationMs: Date.now() - startTime,
        reason: "NO_BIDS_RECEIVED",
      };
    }

    // Determine normalizers across all bids
    const maxLatency = Math.max(...bids.map((b) => b.metrics.round_trip_latency_ms), 200);
    const maxCost = Math.max(...bids.map((b) => b.metrics.cost_per_task_usd), 0.1);

    // Score all received proposals
    const scoredBids: Array<{ bid: AuctionBidFrame; score: ProposalScore }> = [];
    for (const bid of bids) {
      const score = scoreProposal(cfp, bid, {
        maxObservedLatencyMs: maxLatency,
        maxObservedCostUsd: maxCost,
        weights: this.scoringWeights,
      });
      scoredBids.push({ bid, score });
    }

    // Filter qualified bidders and sort by total utility descending
    const qualifiedBids = scoredBids.filter((item) => item.score.qualified);
    qualifiedBids.sort((a, b) => b.score.total_utility - a.score.total_utility);

    if (qualifiedBids.length === 0) {
      // All bidders were disqualified
      for (const item of scoredBids) {
        const rej: AuctionRejectionFrame = {
          type: "auction.rejection",
          cfp_id: cfpId,
          task_id: request.taskId,
          node_id: item.bid.node_id,
          agent_id: item.bid.agent_id,
          reason: item.score.disqualification_reason ?? "REQUIREMENTS_NOT_MET",
          score: 0,
          timestamp: Date.now(),
        };
        rejections.push(rej);
        this.emit("auction_rejection", rej);
      }
      return {
        awarded: false,
        cfpId,
        taskId: request.taskId,
        rejections,
        totalBidsReceived: bids.length,
        durationMs: Date.now() - startTime,
        reason: "NO_QUALIFIED_BIDS",
      };
    }

    const winnerItem = qualifiedBids[0];
    const winningBid = winnerItem.bid;
    const winningScore = winnerItem.score;
    const agentId = winningBid.agent_id ?? winningBid.node_id;

    // Acquire entity leases if requested
    const entityKeys = request.requirements?.entity_keys ?? [];
    let leaseToken = `tdm_lease_${crypto.randomUUID()}`;
    if (entityKeys.length > 0 && this.leaseAcquirer) {
      const leaseRes = await this.leaseAcquirer({
        repoId: request.repoId,
        entityKeys,
        mode: "exclusive",
        ttlSeconds: this.leaseTtlSeconds,
        baseCommit: request.baseCommit,
        taskId: request.taskId,
        holderId: agentId,
      });

      if (!leaseRes.granted) {
        // Lease acquisition conflict -> fail auction
        return {
          awarded: false,
          cfpId,
          taskId: request.taskId,
          rejections: [],
          totalBidsReceived: bids.length,
          durationMs: Date.now() - startTime,
          reason: `LEASE_CLAIM_FAILED: ${leaseRes.error ?? "conflict"}`,
        };
      }
      if (leaseRes.leaseId) {
        leaseToken = `tdm_lease_${leaseRes.leaseId}`;
      }
    }

    const stagingRef = `refs/tandem/agents/${agentId}/${request.taskId}`;
    const award: AuctionAwardFrame = {
      type: "auction.award",
      cfp_id: cfpId,
      task_id: request.taskId,
      node_id: winningBid.node_id,
      agent_id: winningBid.agent_id,
      score: winningScore.total_utility,
      lease_token: leaseToken,
      lease_ttl_ms: this.leaseTtlSeconds * 1000,
      staging_ref: stagingRef,
      timestamp: Date.now(),
    };

    this.emit("auction_award", award);

    // Reject non-winning qualified bids
    for (let i = 1; i < qualifiedBids.length; i++) {
      const loser = qualifiedBids[i];
      const rej: AuctionRejectionFrame = {
        type: "auction.rejection",
        cfp_id: cfpId,
        task_id: request.taskId,
        node_id: loser.bid.node_id,
        agent_id: loser.bid.agent_id,
        reason: "HIGHER_SCORE_SELECTED",
        score: loser.score.total_utility,
        winning_score: winningScore.total_utility,
        timestamp: Date.now(),
      };
      rejections.push(rej);
      this.emit("auction_rejection", rej);
    }

    // Reject disqualified bids
    const disqualifiedBids = scoredBids.filter((item) => !item.score.qualified);
    for (const disq of disqualifiedBids) {
      const rej: AuctionRejectionFrame = {
        type: "auction.rejection",
        cfp_id: cfpId,
        task_id: request.taskId,
        node_id: disq.bid.node_id,
        agent_id: disq.bid.agent_id,
        reason: disq.score.disqualification_reason ?? "REQUIREMENTS_NOT_MET",
        score: 0,
        winning_score: winningScore.total_utility,
        timestamp: Date.now(),
      };
      rejections.push(rej);
      this.emit("auction_rejection", rej);
    }

    return {
      awarded: true,
      cfpId,
      taskId: request.taskId,
      award,
      rejections,
      winningScore,
      totalBidsReceived: bids.length,
      durationMs: Date.now() - startTime,
    };
  }
}
