/**
 * Per-user sockets (dashboard ws_tickets, CLI and agent tokens) are pinned to
 * one workspace; the bootstrap token remains an unscoped service identity.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { WebSocket } from "ws";
import { OutboxConsumer } from "../outbox-consumer.ts";
import { TelemetryStore } from "../telemetry-store.ts";
import { EventsGateway, type GatewayIdentity } from "../gateway.ts";
import type { EventEnvelope, NodeTelemetryPayload } from "@tandem/events";

const BOOTSTRAP = "01234567890123456789012345678901";
const TOKENS: Record<string, GatewayIdentity> = {
  "tdm_ws_alpha": { kind: "principal", principalId: "p-a", workspaceId: "ws-alpha", tokenKind: "ws_ticket", scopes: ["events:read"] },
  "tdm_ws_beta": { kind: "principal", principalId: "p-b", workspaceId: "ws-beta", tokenKind: "ws_ticket", scopes: ["events:read"] },
  "tdm_cli_alpha": { kind: "principal", principalId: "p-d", workspaceId: "ws-alpha", tokenKind: "cli_session", scopes: ["events:read", "git:read"] },
  "tdm_web_cookie": { kind: "principal", principalId: "p-a", workspaceId: "ws-alpha", tokenKind: "web_session", scopes: ["events:read"] },
  "tdm_noscope": { kind: "principal", principalId: "p-c", workspaceId: "ws-alpha", tokenKind: "pat", scopes: ["git:read"] },
};

async function setup() {
  const outbox = new OutboxConsumer();
  const gateway = new EventsGateway(outbox, new TelemetryStore(), {
    bootstrapToken: BOOTSTRAP,
    authenticate: async (t) => TOKENS[t] ?? null,
  });
  const server = createServer((_req, res) => res.writeHead(404).end());
  server.on("upgrade", async (req, socket, head) => {
    const id = await gateway.authorize(req);
    if (!id) return socket.end("HTTP/1.1 401 Unauthorized\r\n\r\n");
    gateway.handleUpgrade(req, socket, head, id);
  });
  await new Promise<void>((r) => server.listen(0, r));
  const port = (server.address() as import("node:net").AddressInfo).port;
  const close = async () => {
    await gateway.close();
    await new Promise<void>((r) => server.close(() => r()));
  };
  return { outbox, gateway, port, close };
}

/** Connects like a browser: the ticket rides in Sec-WebSocket-Protocol. */
function connect(port: number, token: string) {
  const received: any[] = [];
  const ws = new WebSocket(`ws://127.0.0.1:${port}/api/events`, ["tandem-v1", `token.${token}`]);
  ws.on("message", (raw) => received.push(JSON.parse(raw.toString())));
  const opened = new Promise<void>((resolve, reject) => {
    ws.on("open", () => resolve());
    ws.on("error", reject);
  });
  return { ws, received, opened };
}

const settle = () => new Promise((r) => setTimeout(r, 60));

function envelope(workspace: string, seq: number): EventEnvelope {
  return {
    workspace_id: workspace, seq, stream: `repo:r-${workspace}/merge`, stream_version: 1, type: "merge.completed",
    actor_id: "svc", payload: { ok: true }, occurred_at: new Date().toISOString(), hash: "00",
  } as EventEnvelope;
}

const node = (id: string, os: string): NodeTelemetryPayload => ({
  node_id: id, timestamp: Date.now(), os, arch: "arm64",
  cpu: { core_count: 8, utilization_percent: 40, load_average_1m: 2, normalized_load: 0.25 },
  memory: { total_bytes: 16e9, available_bytes: 8e9, utilization_percent: 50 },
  accelerator: { type: "none", vram_total_bytes: 0, vram_free_bytes: 0, gpu_utilization_percent: 0 },
  thermals: { is_throttling: false, thermal_level: "nominal" },
  power: { source: "ac_connected" },
  active_agents: [], local_models_available: [],
});

test("tickets are accepted via subprotocol; cookies and unscoped tokens are not", async () => {
  const { port, close } = await setup();
  for (const bad of ["tdm_web_cookie", "tdm_noscope", "tdm_unknown"]) {
    await assert.rejects(connect(port, bad).opened, `${bad} must be rejected`);
  }
  const ok = connect(port, "tdm_ws_alpha");
  await ok.opened;
  assert.equal(ok.ws.protocol, "tandem-v1", "server selects the tandem-v1 subprotocol");
  ok.ws.close();
  await close();
});

test("per-user sockets only receive their own workspace's events", async () => {
  const { outbox, port, close } = await setup();
  const alpha = connect(port, "tdm_ws_alpha");
  const beta = connect(port, "tdm_ws_beta");
  const svc = connect(port, BOOTSTRAP);
  await Promise.all([alpha.opened, beta.opened, svc.opened]);
  for (const c of [alpha, beta, svc]) c.ws.send(JSON.stringify({ op: "SUBSCRIBE", trace_id: "t", payload: { topics: ["*"] } }));
  await settle();
  outbox.emit("event", envelope("ws-alpha", 1));
  outbox.emit("event", envelope("ws-beta", 2));
  await settle();
  const seqs = (c: typeof alpha) => c.received.filter((f) => f.op === "EVENT").map((f) => f.global_seq);
  assert.deepEqual(seqs(alpha), [1]);
  assert.deepEqual(seqs(beta), [2]);
  assert.deepEqual(seqs(svc), [1, 2], "the service identity sees everything");
  for (const c of [alpha, beta, svc]) c.ws.close();
  await close();
});

test("telemetry is stamped with the sender's workspace and only reaches that workspace", async () => {
  const { port, close } = await setup();
  const dashAlpha = connect(port, "tdm_ws_alpha");
  const dashBeta = connect(port, "tdm_ws_beta");
  const laptop = connect(port, "tdm_cli_alpha"); // a developer's daemon
  await Promise.all([dashAlpha.opened, dashBeta.opened, laptop.opened]);
  for (const c of [dashAlpha, dashBeta]) c.ws.send(JSON.stringify({ op: "SUBSCRIBE", trace_id: "t", payload: { topics: ["telemetry"] } }));
  await settle();
  // The sender claims another workspace; the gateway must overwrite it.
  laptop.ws.send(JSON.stringify({ op: "TELEMETRY", payload: { ...node("mbp-1", "darwin"), workspace_id: "ws-beta" } }));
  await settle();
  const tel = (c: typeof dashAlpha) => c.received.filter((f) => f.op === "TELEMETRY");
  assert.equal(tel(dashAlpha).length, 1);
  assert.equal(tel(dashAlpha)[0].payload.workspace_id, "ws-alpha");
  assert.equal(tel(dashBeta).length, 0, "workspace claimed in the payload is ignored");

  // A late subscriber gets the current fleet as a snapshot.
  const late = connect(port, "tdm_ws_alpha");
  await late.opened;
  late.ws.send(JSON.stringify({ op: "SUBSCRIBE", trace_id: "t", payload: { topics: ["telemetry:*"] } }));
  await settle();
  assert.deepEqual(tel(late).map((f) => f.payload.node_id), ["mbp-1"]);
  for (const c of [dashAlpha, dashBeta, laptop, late]) c.ws.close();
  await close();
});

test("live auction frames are scoped by the CFP's workspace", async () => {
  const { gateway, port, close } = await setup();
  const alpha = connect(port, "tdm_ws_alpha");
  const beta = connect(port, "tdm_ws_beta");
  const svc = connect(port, BOOTSTRAP);
  await Promise.all([alpha.opened, beta.opened, svc.opened]);
  for (const c of [alpha, beta, svc]) c.ws.send(JSON.stringify({ op: "SUBSCRIBE", trace_id: "t", payload: { topics: ["*"] } }));
  await settle();
  gateway.broadcastAuctionFrame({ type: "auction.cfp", cfp_id: "c1", task_id: "t1", workspace_id: "ws-alpha", timestamp: 1 }, "auction:cfp");
  gateway.broadcastAuctionFrame({ type: "auction.award", cfp_id: "c1", task_id: "t1", node_id: "mbp", timestamp: 2 }, "auction:award");
  gateway.broadcastAuctionFrame({ type: "auction.award", cfp_id: "unknown", task_id: "tx", node_id: "n", timestamp: 3 }, "auction:award");
  await settle();
  const auctions = (c: { received: any[] }) =>
    c.received.filter((f) => (f.type ?? f.payload?.type ?? "").startsWith("auction.")).map((f) => f.type ?? f.payload.type);
  assert.deepEqual(auctions(alpha), ["auction.cfp", "auction.cfp", "auction.award", "auction.award"], "raw + wrapped copies, own workspace only");
  assert.deepEqual(auctions(beta), [], "another workspace sees no auction traffic");
  assert.equal(auctions(svc).length, 6, "services see all, including frames with no known workspace");
  for (const c of [alpha, beta, svc]) c.ws.close();
  await close();
});
