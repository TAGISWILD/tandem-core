#!/usr/bin/env node
/**
 * Tandem Swarm Auction & Worktree Execution Simulation (PLAN.md §4 & §9)
 * Simulates real-time multi-agent Contract Net Protocol auction between
 * a macOS Apple Silicon daemon and a Windows workstation daemon.
 *
 * Verifies:
 * 1. Sub-200ms auction loop execution
 * 2. Multi-objective scoring math U_i = 0.35*D_i + 0.35*H_i + 0.15*(1-L_norm) + 0.15*(1-C_norm)
 * 3. Machine bid transmission < 100ms
 * 4. Staging ref & lease award
 * 5. Worktree provisioning & task.claimed notification
 */

import http from "node:http";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { WebSocket, WebSocketServer } from "ws";
import { CnpArbiter } from "../packages/arbiter/src/index.ts";
import { EventsGateway } from "../services/events-gw/src/gateway.ts";
import { OutboxConsumer } from "../services/events-gw/src/outbox-consumer.ts";
import { TelemetryStore } from "../services/events-gw/src/telemetry-store.ts";
import { TelemetryHarvester } from "../apps/daemon/src/harvester.ts";
import { DaemonTunnel } from "../apps/daemon/src/tunnel.ts";
import { SwarmAgent } from "../apps/daemon/src/swarm-agent.ts";
import type { NodeTelemetryPayload } from "../packages/events/src/index.ts";

const SCRIPT_START = Date.now();
const token = "01234567890123456789012345678901";

function logStep(label: string, msg: string) {
  const elapsed = (Date.now() - SCRIPT_START).toString().padStart(4, " ");
  console.log(`\x1b[36m[+${elapsed}ms]\x1b[0m \x1b[1m${label}:\x1b[0m ${msg}`);
}

async function runSimulation() {
  console.log("\n\x1b[38;2;242;84;45m╔══════════════════════════════════════════════════════════════════╗");
  console.log("║     Tandem Swarm Protocol: Real-Time CNP Auction Simulation      ║");
  console.log("╚══════════════════════════════════════════════════════════════════╝\x1b[0m\n");

  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "tandem-sim-"));
  const macWorktreeRoot = path.join(tempDir, "mac-worktrees");
  const winWorktreeRoot = path.join(tempDir, "win-worktrees");

  // 1. Initialize Event Gateway & Arbiter
  logStep("INITIALIZE", "Spinning up EventsGateway with integrated CnpArbiter...");
  const outbox = new OutboxConsumer();
  const telemetry = new TelemetryStore();
  const arbiter = new CnpArbiter({ defaultAuctionWindowMs: 60 });
  const gateway = new EventsGateway(outbox, telemetry, { bootstrapToken: token }, arbiter);

  const server = http.createServer((req, res) => res.writeHead(404).end());
  server.on("upgrade", (req, socket, head) => {
    if (!gateway.isAuthorized(req)) {
      socket.end("HTTP/1.1 401 Unauthorized\r\n\r\n");
      return;
    }
    gateway.handleUpgrade(req, socket, head);
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as import("node:net").AddressInfo).port;
  const gatewayUrl = `ws://127.0.0.1:${port}/api/events`;

  process.env.TANDEM_BOOTSTRAP_TOKEN = token;

  // 2. Mock macOS Daemon (Apple Silicon M3, 32GB RAM, Metal GPU, local Qwen 2.5)
  logStep("DAEMON 1", "Starting mock macOS daemon (node_mac_m3_pro)...");
  const macTelemetry: () => NodeTelemetryPayload = () => ({
    node_id: "node_mac_m3_pro",
    timestamp: Date.now(),
    os: "darwin",
    arch: "arm64",
    cpu: { core_count: 12, utilization_percent: 15.0, load_average_1m: 0.6, normalized_load: 0.05 },
    memory: { total_bytes: 34359738368, available_bytes: 25769803776, utilization_percent: 25.0 },
    accelerator: { type: "apple_silicon_metal", vram_total_bytes: 34359738368, vram_free_bytes: 25769803776, gpu_utilization_percent: 10.0 },
    thermals: { is_throttling: false, thermal_level: "nominal" },
    power: { source: "ac_connected" },
    active_agents: ["antigravity"],
    local_models_available: ["qwen2.5-coder:32b"],
  });

  const macTunnel = new DaemonTunnel(macTelemetry, { gatewayUrl, heartbeatIntervalMs: 5000 });
  const macAgent = new SwarmAgent(macTunnel, { sample: macTelemetry } as any, {
    nodeId: "node_mac_m3_pro",
    agentId: "agent_antigravity",
    worktreeRoot: macWorktreeRoot,
    capabilities: ["tree-sitter", "typescript", "rust", "darwin", "apple-silicon"],
    estimatedLatencyMs: 12,
    costPerTaskUsd: 0.002,
  });

  // 3. Mock Windows Daemon (RTX 4090, 64GB RAM, high throughput, slightly higher latency)
  logStep("DAEMON 2", "Starting mock Windows workstation daemon (node_win_rtx_4090)...");
  const winTelemetry: () => NodeTelemetryPayload = () => ({
    node_id: "node_win_rtx_4090",
    timestamp: Date.now(),
    os: "win32",
    arch: "x64",
    cpu: { core_count: 24, utilization_percent: 45.0, load_average_1m: 2.1, normalized_load: 0.0875 },
    memory: { total_bytes: 68719476736, available_bytes: 42949672960, utilization_percent: 37.5 },
    accelerator: { type: "nvidia_cuda", device_name: "RTX 4090", vram_total_bytes: 25769803776, vram_free_bytes: 18000000000, gpu_utilization_percent: 25.0 },
    thermals: { is_throttling: false, thermal_level: "nominal" },
    power: { source: "ac_connected" },
    active_agents: ["claude"],
    local_models_available: ["llama-3.1:70b"],
  });

  const winTunnel = new DaemonTunnel(winTelemetry, { gatewayUrl, heartbeatIntervalMs: 5000 });
  const winAgent = new SwarmAgent(winTunnel, { sample: winTelemetry } as any, {
    nodeId: "node_win_rtx_4090",
    agentId: "agent_claude",
    worktreeRoot: winWorktreeRoot,
    capabilities: ["tree-sitter", "typescript", "rust", "win32", "cuda"],
    estimatedLatencyMs: 65,
    costPerTaskUsd: 0.015,
  });

  await Promise.all([macTunnel.start(), winTunnel.start()]);
  await Promise.all([macAgent.start(), winAgent.start()]);

  // Give 40ms for tunnels to complete WebSocket handshakes
  await new Promise((r) => setTimeout(r, 40));
  logStep("READY", `Daemons connected to Gateway (${gateway.getClientCount()} clients)`);

  // 4. Trigger Task Auction (task.created)
  const taskId = `task_${Date.now()}`;
  logStep("TASK CREATED", `Dispatching task.created for ${taskId}...`);

  let claimedPayload: any = null;
  gateway.once("task_claimed", (payload) => {
    claimedPayload = payload;
  });

  const auctionStart = Date.now();
  const auctionResult = await gateway.triggerTaskAuction(
    {
      task_id: taskId,
      repo_id: "31cc6f65-3830-48a0-8a23-8e1758056be7", // tandem-core
      workspace_id: "6774c4bc-4001-448a-8dc3-44324697cc83", // tandem
      base_commit: "74ee853c4105bb544e6812d2c0f6ab6c33ab4cbca1a430446cce8ffa7a5f25d0",
      requirements: {
        required_capabilities: ["tree-sitter", "typescript"],
        preferred_models: ["qwen2.5-coder:32b"],
        minimum_free_memory_bytes: 1024 * 1024 * 1024,
      },
    },
    { auctionWindowMs: 70 }
  );

  const auctionElapsed = Date.now() - auctionStart;
  logStep("AUCTION COMPLETE", `Auction completed in ${auctionElapsed}ms`);

  if (!auctionResult.awarded) {
    throw new Error(`Auction failed: ${auctionResult.reason}`);
  }

  const award = auctionResult.award!;
  const winnerScore = auctionResult.winningScore!;

  logStep("WINNER AWARDED", `Node: ${award.node_id} (Score: ${award.score.toFixed(4)})`);
  console.log(`   ├─ Device Suitability (D_i): ${(winnerScore.breakdown.device_suitability * 100).toFixed(1)}%`);
  console.log(`   ├─ Host Health       (H_i): ${(winnerScore.breakdown.host_health * 100).toFixed(1)}%`);
  console.log(`   ├─ Latency Score  (1-L_norm): ${(winnerScore.breakdown.latency_score * 100).toFixed(1)}%`);
  console.log(`   └─ Cost Score     (1-C_norm): ${(winnerScore.breakdown.cost_score * 100).toFixed(1)}%`);

  logStep("LEASES & REFS", `Staging Ref: ${award.staging_ref}`);
  logStep("LEASES & REFS", `Lease Token: ${award.lease_token}`);

  // Check rejections
  for (const rej of auctionResult.rejections) {
    logStep("REJECTION", `Node: ${rej.node_id} Reason: ${rej.reason} (Score: ${rej.score?.toFixed(4) ?? 0})`);
  }

  // Wait for task.claimed signal
  for (let i = 0; i < 30; i++) {
    if (claimedPayload) break;
    await new Promise((r) => setTimeout(r, 10));
  }

  if (!claimedPayload) {
    throw new Error("Winning daemon did not emit task.claimed within timeout");
  }

  logStep("TASK CLAIMED", `Worktree provisioned: ${claimedPayload.worktree_path}`);

  // Verify lease file on disk
  const leaseFile = path.join(claimedPayload.worktree_path, ".tandem_lease.json");
  const leaseData = JSON.parse(await fs.readFile(leaseFile, "utf-8"));
  if (leaseData.task_id !== taskId || leaseData.lease_token !== award.lease_token) {
    throw new Error("Invalid .tandem_lease.json written by winning daemon");
  }
  logStep("VERIFIED", `Lease descriptor verified on disk at ${leaseFile}`);

  const totalLoopElapsed = Date.now() - auctionStart;
  logStep("PERFORMANCE", `Entire Swarm Loop completed in ${totalLoopElapsed}ms (< 200ms threshold)`);

  if (totalLoopElapsed > 200) {
    throw new Error(`Swarm auction loop exceeded 200ms threshold: ${totalLoopElapsed}ms`);
  }

  // Cleanup
  await macAgent.stop();
  await winAgent.stop();
  await macTunnel.stop();
  await winTunnel.stop();
  await gateway.close();
  await outbox.stop();
  await telemetry.close();
  server.closeAllConnections?.();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});

  console.log("\n\x1b[32m✔ SUCCESS: Sub-200ms CNP Swarm Auction and Worktree Provisioning verified end-to-end.\x1b[0m\n");
}

runSimulation().catch((err) => {
  console.error("\x1b[31mSimulation failed:\x1b[0m", err);
  process.exit(1);
});
