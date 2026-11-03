/**
 * Tandem Event Gateway Server (/api/events) (PLAN.md §9)
 * Pure WebSocket Engine backed by Redis Streams, Pub/Sub, and Neon Outbox.
 * Telemetry heartbeats stream exclusively as typed frames over /api/events.
 */

import { createServer } from "node:http";
import { OutboxConsumer } from "./outbox-consumer.ts";
import { TelemetryStore } from "./telemetry-store.ts";
import { EventsGateway } from "./gateway.ts";

const token = process.env.TANDEM_BOOTSTRAP_TOKEN ?? "";
if (token.length < 32) {
  console.error("TANDEM_BOOTSTRAP_TOKEN must be set (at least 32 characters)");
  process.exit(1);
}

const port = Number(process.env.PORT ?? 8080);

// Initialize Outbox Consumer
const outbox = new OutboxConsumer({
  databaseUrl: process.env.TANDEM_EVENTS_DATABASE_URL ?? process.env.DATABASE_URL,
  redisUrl: process.env.REDIS_URL,
});

// Initialize Telemetry Store
const telemetryStore = new TelemetryStore({
  redisUrl: process.env.REDIS_URL,
});

// Initialize Gateway
const gateway = new EventsGateway(outbox, telemetryStore, {
  bootstrapToken: token,
});

// HTTP Server: Health check and WebSocket upgrade endpoint
const server = createServer((req, res) => {
  const url = new URL(req.url ?? "/", "http://internal");

  if (url.pathname === "/healthz") {
    res.writeHead(200, { "content-type": "text/plain" }).end("ok\n");
    return;
  }

  // All runtime telemetry & events flow over WebSocket; raw HTTP returns 426
  res.writeHead(426, { "content-type": "text/plain" }).end("upgrade required\n");
});

server.on("upgrade", (req, socket, head) => {
  const path = new URL(req.url ?? "/", "http://internal").pathname;
  if (path !== "/api/events" || !gateway.isAuthorized(req)) {
    socket.end("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
    return;
  }
  gateway.handleUpgrade(req, socket, head);
});

// Start services
async function main() {
  await outbox.start();

  server.listen(port, () => {
    console.log(`[EventsGateway] Listening on :${port} (/api/events)`);
  });

  const shutdown = async () => {
    console.log("\n[EventsGateway] Shutting down gracefully...");
    server.close();
    await gateway.close();
    await outbox.stop();
    await telemetryStore.close();
    process.exit(0);
  };

  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

main().catch((err) => {
  console.error("[EventsGateway] Fatal startup error:", err);
  process.exit(1);
});
