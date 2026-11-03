/**
 * Tandem Swarm Agent Loop (PLAN.md §4 & §9)
 * Coordinates rapid sub-100ms machine bidding upon receiving AuctionCFPFrame,
 * evaluates node capability match, provisions isolated worktrees on award,
 * and emits task.claimed signals.
 */

import { EventEmitter } from "node:events";
import fs from "node:fs/promises";
import path from "node:path";
import type {
  AuctionCFPFrame,
  AuctionBidFrame,
  AuctionAwardFrame,
  AuctionRejectionFrame,
} from "@tandem/events";
import type { DaemonTunnel } from "./tunnel.ts";
import type { TelemetryHarvester } from "./harvester.ts";

export interface SwarmAgentConfig {
  nodeId: string;
  agentId?: string;
  capabilities?: string[];
  worktreeRoot?: string;
  estimatedLatencyMs?: number;
  costPerTaskUsd?: number;
}

export class SwarmAgent extends EventEmitter {
  public readonly nodeId: string;
  public readonly agentId: string;
  public readonly capabilities: string[];
  public readonly worktreeRoot: string;
  private readonly tunnel: DaemonTunnel;
  private readonly harvester: TelemetryHarvester;
  private readonly estimatedLatencyMs: number;
  private readonly costPerTaskUsd: number;
  private isRunning = false;

  constructor(
    tunnel: DaemonTunnel,
    harvester: TelemetryHarvester,
    config: SwarmAgentConfig
  ) {
    super();
    this.tunnel = tunnel;
    this.harvester = harvester;
    this.nodeId = config.nodeId;
    this.agentId = config.agentId ?? config.nodeId;
    this.capabilities = config.capabilities ?? [
      "tree-sitter",
      "node",
      "typescript",
      process.platform,
    ];
    this.worktreeRoot =
      config.worktreeRoot ??
      path.join(process.cwd(), ".tandem", "worktrees");
    this.estimatedLatencyMs = config.estimatedLatencyMs ?? 15;
    this.costPerTaskUsd = config.costPerTaskUsd ?? 0.005;

    this.setupListeners();
  }

  private setupListeners(): void {
    // 1. Process CFP and submit machine bid sub-100ms
    this.tunnel.on("auction_cfp", async (cfp: AuctionCFPFrame) => {
      if (!this.isRunning) return;
      await this.handleAuctionCfp(cfp);
    });

    // 2. Process Auction Award
    this.tunnel.on("auction_award", async (award: AuctionAwardFrame) => {
      if (!this.isRunning) return;
      if (award.node_id === this.nodeId || award.agent_id === this.agentId) {
        await this.handleAuctionAward(award);
      }
    });

    // 3. Process Auction Rejection
    this.tunnel.on("auction_rejection", (rej: AuctionRejectionFrame) => {
      if (!this.isRunning) return;
      if (rej.node_id === this.nodeId || rej.agent_id === this.agentId) {
        this.emit("auction_rejected", rej);
      }
    });
  }

  async start(): Promise<void> {
    this.isRunning = true;
  }

  async stop(): Promise<void> {
    this.isRunning = false;
  }

  /**
   * Evaluates incoming CFP requirements and submits machine bid within sub-100ms
   */
  async handleAuctionCfp(cfp: AuctionCFPFrame): Promise<boolean> {
    const startMs = Date.now();
    const sample = this.harvester.sample();
    const reqs = cfp.requirements ?? {};

    // 1. Capability check
    const requiredCaps = reqs.required_capabilities ?? [];
    const hasAllCaps = requiredCaps.every((c) => this.capabilities.includes(c));
    if (!hasAllCaps) {
      console.log(`[SwarmAgent:${this.nodeId}] Skipping CFP ${cfp.cfp_id}: missing capabilities`);
      return false;
    }

    // 2. Memory check
    const minMemory = reqs.minimum_free_memory_bytes ?? 0;
    if (minMemory > 0 && sample.memory.available_bytes < minMemory) {
      console.log(`[SwarmAgent:${this.nodeId}] Skipping CFP ${cfp.cfp_id}: insufficient memory`);
      return false;
    }

    // 3. Construct AuctionBidFrame
    const cpuIdlePct = Math.max(0, 100 - sample.cpu.utilization_percent);
    const gpuIdlePct = sample.accelerator
      ? Math.max(0, 100 - (sample.accelerator.gpu_utilization_percent ?? 0))
      : 0;

    const bid: AuctionBidFrame = {
      type: "auction.bid",
      cfp_id: cfp.cfp_id,
      task_id: cfp.task_id,
      node_id: this.nodeId,
      agent_id: this.agentId,
      timestamp: Date.now(),
      metrics: {
        round_trip_latency_ms: this.estimatedLatencyMs,
        available_memory_bytes: sample.memory.available_bytes,
        cpu_idle_pct: cpuIdlePct,
        gpu_idle_pct: gpuIdlePct,
        local_model_loaded: sample.local_models_available?.[0] ?? null,
        cost_per_task_usd: this.costPerTaskUsd,
        capabilities: this.capabilities,
      },
    };

    // 4. Transmit bid over WebSocket tunnel
    this.tunnel.send(bid);
    const elapsedMs = Date.now() - startMs;
    this.emit("bid_submitted", { bid, elapsedMs });
    console.log(`[SwarmAgent:${this.nodeId}] Bid submitted for task ${cfp.task_id} in ${elapsedMs}ms`);
    return true;
  }

  /**
   * On winning the auction: provisions worktree, claims lease, and signals task.claimed
   */
  async handleAuctionAward(award: AuctionAwardFrame): Promise<string> {
    console.log(`[SwarmAgent:${this.nodeId}] Award won for task ${award.task_id}! Score: ${award.score}`);

    // 1. Provision isolated worktree at .tandem/worktrees/task_<id>
    const worktreePath = path.join(this.worktreeRoot, `task_${award.task_id}`);
    await fs.mkdir(worktreePath, { recursive: true });

    // 2. Write lease descriptor metadata
    const leaseFile = path.join(worktreePath, ".tandem_lease.json");
    await fs.writeFile(
      leaseFile,
      JSON.stringify(
        {
          task_id: award.task_id,
          node_id: this.nodeId,
          agent_id: this.agentId,
          lease_token: award.lease_token,
          lease_ttl_ms: award.lease_ttl_ms,
          staging_ref: award.staging_ref,
          acquired_at: new Date().toISOString(),
        },
        null,
        2
      )
    );

    // 3. Emit task.claimed signal back to the WebSocket broker
    const claimSignal = {
      type: "task.claimed",
      payload: {
        task_id: award.task_id,
        node_id: this.nodeId,
        agent_id: this.agentId,
        lease_token: award.lease_token,
        staging_ref: award.staging_ref,
        worktree_path: worktreePath,
        timestamp: Date.now(),
      },
    };

    this.tunnel.send(claimSignal);
    this.emit("task_claimed", { award, worktreePath });
    console.log(`[SwarmAgent:${this.nodeId}] Worktree provisioned at ${worktreePath}. Signal task.claimed emitted.`);
    return worktreePath;
  }
}
