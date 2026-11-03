/**
 * Automated Test Suite for Events Gateway & Telemetry Store
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { WebSocket } from "ws";
import { OutboxConsumer } from "../outbox-consumer.ts";
import { TelemetryStore } from "../telemetry-store.ts";
import { EventsGateway } from "../gateway.ts";
import { matchesTopic } from "../topic-matcher.ts";
import type { EventEnvelope, NodeTelemetryPayload } from "@tandem/events";

test("topic matcher matches exact and glob patterns", () => {
  assert.equal(matchesTopic("repo:123:*", "repo:123:git.ref.updated"), true);
  assert.equal(matchesTopic("repo:123:*", "repo:999:git.ref.updated"), false);
  assert.equal(matchesTopic("*", "anything"), true);
  assert.equal(matchesTopic("task:*:ObservationEmitted", "task:t_1:ObservationEmitted"), true);
  assert.equal(matchesTopic("task:*:ObservationEmitted", "task:t_1:TaskCreated"), false);
});

test("telemetry store records and retrieves node snapshots in memory fallback", async () => {
  const store = new TelemetryStore({ defaultTtlSeconds: 2 });
  const sample: NodeTelemetryPayload = {
    node_id: "node_test_mac_01",
    timestamp: Date.now(),
    os: "darwin",
    arch: "arm64",
    cpu: {
      core_count: 8,
      utilization_percent: 25.5,
      load_average_1m: 1.5,
      normalized_load: 0.1875,
    },
    memory: {
      total_bytes: 32000000000,
      available_bytes: 20000000000,
      utilization_percent: 37.5,
    },
    accelerator: {
      type: "apple_silicon_metal",
      device_name: "Apple M3",
      vram_total_bytes: 32000000000,
      vram_free_bytes: 20000000000,
      gpu_utilization_percent: 5.0,
    },
    thermals: {
      is_throttling: false,
      thermal_level: "nominal",
    },
    power: {
      source: "ac_connected",
    },
    active_agents: ["claude_code"],
    local_models_available: ["qwen2.5-coder:32b"],
  };

  await store.recordTelemetry(sample);
  const fetched = await store.getNodeTelemetry("node_test_mac_01");
  assert.ok(fetched);
  assert.equal(fetched.node_id, "node_test_mac_01");
  assert.equal(fetched.cpu.core_count, 8);
  assert.equal(fetched.cpu.utilization_percent, 25.5);

  const active = await store.getActiveNodes();
  assert.equal(active.length, 1);
  assert.equal(active[0].node_id, "node_test_mac_01");

  await store.close();
});

test("gateway handles authentication, subscriptions, and event broadcasting", async () => {
  const bootstrapToken = "01234567890123456789012345678901";
  const outbox = new OutboxConsumer();
  const telemetry = new TelemetryStore();
  const gateway = new EventsGateway(outbox, telemetry, {
    bootstrapToken,
  });

  const server = createServer((req, res) => {
    res.writeHead(404).end();
  });

  server.on("upgrade", (req, socket, head) => {
    if (!gateway.isAuthorized(req)) {
      socket.end("HTTP/1.1 401 Unauthorized\r\n\r\n");
      return;
    }
    gateway.handleUpgrade(req, socket, head);
  });

  await new Promise<void>((resolve) => server.listen(0, resolve));
  const port = (server.address() as import("node:net").AddressInfo).port;

  // 1. Unauthorized connection should fail
  await assert.rejects(
    new Promise((_, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/api/events`);
      ws.on("error", reject);
      ws.on("open", () => reject(new Error("Should not open")));
    })
  );

  // 2. Authorized connection with Bearer header
  const receivedMessages: any[] = [];
  const messageListeners: Array<(msg: any) => void> = [];

  const ws = new WebSocket(`ws://127.0.0.1:${port}/api/events`, {
    headers: { Authorization: `Bearer ${bootstrapToken}` },
  });

  ws.on("message", (raw) => {
    const parsed = JSON.parse(raw.toString());
    if (messageListeners.length > 0) {
      const listener = messageListeners.shift()!;
      listener(parsed);
    } else {
      receivedMessages.push(parsed);
    }
  });

  function waitForNextMessage(): Promise<any> {
    if (receivedMessages.length > 0) {
      return Promise.resolve(receivedMessages.shift());
    }
    return new Promise((resolve) => {
      messageListeners.push(resolve);
    });
  }

  await new Promise<void>((resolve) => ws.on("open", resolve));

  // Receive greeting ACK
  const initialAck = await waitForNextMessage();
  assert.equal(initialAck.op, "ACK");

  // Subscribe to task:task_01:*
  ws.send(
    JSON.stringify({
      op: "SUBSCRIBE",
      trace_id: "tr_test_1",
      payload: { topics: ["task:task_01:*"] },
    })
  );

  const subAck = await waitForNextMessage();
  assert.equal(subAck.op, "ACK");
  assert.deepEqual(subAck.details.subscribed_topics, ["task:task_01:*"]);

  // Dispatch matching event through outbox
  const sampleEnvelope: EventEnvelope = {
    workspace_id: "ws_123",
    seq: 100,
    stream: "task:task_01",
    stream_version: 1,
    type: "agent.observation_emitted",
    actor_id: "act_123",
    payload: {
      task_id: "task_01",
      stream: "stdout",
      chunk: "Building AST...",
    },
    occurred_at: new Date().toISOString(),
    hash: "abc123hash",
  };

  await outbox.injectEvent(sampleEnvelope);

  const eventFrame = await waitForNextMessage();
  assert.equal(eventFrame.op, "EVENT");
  assert.equal(eventFrame.global_seq, 100);
  assert.equal(eventFrame.payload.stream, "task:task_01");

  // Test node.telemetry streaming over WebSocket
  const telemetrySample: NodeTelemetryPayload = {
    node_id: "node_ws_stream_01",
    timestamp: Date.now(),
    os: "darwin",
    arch: "arm64",
    cpu: { core_count: 8, utilization_percent: 15.0, load_average_1m: 0.8, normalized_load: 0.1 },
    memory: { total_bytes: 16000000000, available_bytes: 10000000000, utilization_percent: 37.5 },
    accelerator: { type: "apple_silicon_metal", vram_total_bytes: 16000000000, vram_free_bytes: 10000000000, gpu_utilization_percent: 2.0 },
    thermals: { is_throttling: false, thermal_level: "nominal" },
    power: { source: "ac_connected" },
    active_agents: ["antigravity"],
    local_models_available: [],
  };

  ws.send(JSON.stringify({ type: "node.telemetry", payload: telemetrySample }));
  // Allow time for store write
  await new Promise((r) => setTimeout(r, 50));
  const retrieved = await telemetry.getNodeTelemetry("node_ws_stream_01");
  assert.ok(retrieved);
  assert.equal(retrieved.node_id, "node_ws_stream_01");

  ws.terminate();
  await gateway.close();
  await outbox.stop();
  await telemetry.close();
  server.closeAllConnections?.();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});
