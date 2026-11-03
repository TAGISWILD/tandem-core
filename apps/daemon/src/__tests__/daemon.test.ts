/**
 * Automated Integration Test for Tandem Client Daemon
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { WebSocketServer } from "ws";
import { TelemetryHarvester } from "../harvester.ts";
import { DaemonTunnel } from "../tunnel.ts";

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
