/**
 * Automated Integration Test for Tandem Client Daemon
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { WebSocketServer } from "ws";
import { TelemetryHarvester } from "../harvester.ts";
import { DaemonTunnel } from "../tunnel.ts";
import { SwarmAgent } from "../swarm-agent.ts";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

test("telemetry harvester captures valid host metrics", () => {
  const harvester = new TelemetryHarvester("node_daemon_test_01");
  const sample1 = harvester.sample();
  assert.equal(sample1.node_id, "node_daemon_test_01");
  assert.ok(sample1.cpu.core_count >= 1);
  assert.ok(sample1.memory.total_bytes > 0);
  assert.ok(sample1.memory.available_bytes > 0);

  const sample2 = harvester.sample();
  assert.equal(sample2.node_id, "node_daemon_test_01");
});

test("daemon tunnel connects to gateway and streams node.telemetry frames", async () => {
  const bootstrapToken = "01234567890123456789012345678901";
  process.env.TANDEM_BOOTSTRAP_TOKEN = bootstrapToken;

  const server = createServer((req, res) => res.writeHead(404).end());
  const wss = new WebSocketServer({ noServer: true });

  let receivedFrame: any = null;

  wss.on("connection", (socket) => {
    socket.on("message", (data) => {
      try {
        const parsed = JSON.parse(data.toString());
        if (parsed.type === "node.telemetry") {
          receivedFrame = parsed;
        }
      } catch {
        // Ignore
      }
    });
  });

  server.on("upgrade", (req, socket, head) => {
    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit("connection", ws, req);
    });
  });

  await new Promise<void>((resolve) => server.listen(0, resolve));
  const port = (server.address() as import("node:net").AddressInfo).port;

  const harvester = new TelemetryHarvester("node_tunnel_test_42");
  const tunnel = new DaemonTunnel(() => harvester.sample(), {
    gatewayUrl: `ws://127.0.0.1:${port}/api/events`,
    heartbeatIntervalMs: 50, // Rapid test pulse
  });

  await tunnel.start();

  // Wait for telemetry frame to reach mock gateway
  for (let i = 0; i < 20; i++) {
    await new Promise((r) => setTimeout(r, 50));
    if (receivedFrame) break;
  }

  assert.ok(receivedFrame, "Telemetry was received over WebSocket tunnel");
  assert.equal(receivedFrame.type, "node.telemetry");
  assert.equal(receivedFrame.payload.node_id, "node_tunnel_test_42");

  await tunnel.stop();
  for (const client of wss.clients) {
    client.terminate();
  }
  await new Promise<void>((resolve) => wss.close(() => resolve()));
  server.closeAllConnections?.();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

test("swarm agent evaluates CFP, transmits bid < 100ms, and provisions worktree on award", async () => {
  const bootstrapToken = "01234567890123456789012345678901";
  process.env.TANDEM_BOOTSTRAP_TOKEN = bootstrapToken;

  const server = createServer((req, res) => res.writeHead(404).end());
  const wss = new WebSocketServer({ noServer: true });

  let serverSocket: any = null;
  let receivedBid: any = null;
  let receivedClaim: any = null;

  wss.on("connection", (socket) => {
    serverSocket = socket;
    socket.on("message", (data) => {
      try {
        const parsed = JSON.parse(data.toString());
        if (parsed.type === "auction.bid") {
          receivedBid = parsed;
        } else if (parsed.type === "task.claimed") {
          receivedClaim = parsed;
        }
      } catch {
        // Ignore
      }
    });
  });

  server.on("upgrade", (req, socket, head) => {
    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit("connection", ws, req);
    });
  });

  await new Promise<void>((resolve) => server.listen(0, resolve));
  const port = (server.address() as import("node:net").AddressInfo).port;

  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "tandem-swarm-test-"));
  const worktreeRoot = path.join(tempDir, "worktrees");

  const harvester = new TelemetryHarvester("node_test_mac_01");
  const tunnel = new DaemonTunnel(() => harvester.sample(), {
    gatewayUrl: `ws://127.0.0.1:${port}/api/events`,
    heartbeatIntervalMs: 1000,
  });

  const agent = new SwarmAgent(tunnel, harvester, {
    nodeId: "node_test_mac_01",
    agentId: "agent_antigravity",
    worktreeRoot,
    capabilities: ["tree-sitter", "node", "typescript", "darwin"],
  });

  await tunnel.start();
  await agent.start();

  // Wait for server to register connection
  while (!serverSocket) {
    await new Promise((r) => setTimeout(r, 10));
  }

  // 1. Gateway sends AuctionCFPFrame
  const cfp = {
    type: "auction.cfp",
    cfp_id: "cfp_task_42",
    task_id: "task_42",
    repo_id: "repo_tandem_core",
    workspace_id: "ws_tandem",
    base_commit: "base42sha",
    timestamp: Date.now(),
    auction_window_ms: 150,
    requirements: {
      required_capabilities: ["tree-sitter"],
      minimum_free_memory_bytes: 10 * 1024 * 1024,
    },
  };

  const bidStart = Date.now();
  serverSocket.send(JSON.stringify(cfp));

  // 2. Wait for daemon to respond with AuctionBidFrame
  while (!receivedBid) {
    await new Promise((r) => setTimeout(r, 10));
  }
  const bidElapsed = Date.now() - bidStart;

  assert.ok(bidElapsed < 100, `Bid response took ${bidElapsed}ms (expected < 100ms)`);
  assert.equal(receivedBid.type, "auction.bid");
  assert.equal(receivedBid.cfp_id, "cfp_task_42");
  assert.equal(receivedBid.node_id, "node_test_mac_01");
  assert.equal(receivedBid.agent_id, "agent_antigravity");
  assert.ok(receivedBid.metrics.available_memory_bytes > 0);
  assert.ok(receivedBid.metrics.cpu_idle_pct >= 0);

  // 3. Gateway emits AuctionAwardFrame to winning node
  const award = {
    type: "auction.award",
    cfp_id: "cfp_task_42",
    task_id: "task_42",
    node_id: "node_test_mac_01",
    agent_id: "agent_antigravity",
    score: 0.942,
    lease_token: "tdm_lease_abc123",
    lease_ttl_ms: 300000,
    staging_ref: "refs/tandem/agents/agent_antigravity/task_42",
    timestamp: Date.now(),
  };

  serverSocket.send(JSON.stringify(award));

  // 4. Wait for task.claimed signal
  while (!receivedClaim) {
    await new Promise((r) => setTimeout(r, 10));
  }

  assert.equal(receivedClaim.type, "task.claimed");
  assert.equal(receivedClaim.payload.task_id, "task_42");
  assert.equal(receivedClaim.payload.node_id, "node_test_mac_01");
  assert.equal(receivedClaim.payload.lease_token, "tdm_lease_abc123");

  // 5. Verify isolated worktree provisioned on disk
  const expectedWorktree = path.join(worktreeRoot, "task_task_42");
  const leaseFile = path.join(expectedWorktree, ".tandem_lease.json");
  const leaseContent = JSON.parse(await fs.readFile(leaseFile, "utf-8"));

  assert.equal(leaseContent.task_id, "task_42");
  assert.equal(leaseContent.lease_token, "tdm_lease_abc123");
  assert.equal(leaseContent.staging_ref, "refs/tandem/agents/agent_antigravity/task_42");

  // Cleanup
  await agent.stop();
  await tunnel.stop();
  for (const client of wss.clients) {
    client.terminate();
  }
  await new Promise<void>((resolve) => wss.close(() => resolve()));
  server.closeAllConnections?.();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
});
