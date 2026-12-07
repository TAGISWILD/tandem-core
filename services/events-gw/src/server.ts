/**
 * Tandem Event Gateway Server (/api/events) (PLAN.md §9)
 * Pure WebSocket Engine backed by Redis Streams, Pub/Sub, and Neon Outbox.
 * Telemetry heartbeats stream exclusively as typed frames over /api/events.
 */

import { createHash } from "node:crypto";
import { createServer } from "node:http";
import pg from "pg";
import { OutboxConsumer } from "./outbox-consumer.ts";
import { TelemetryStore } from "./telemetry-store.ts";
import { EventsGateway } from "./gateway.ts";
import { ParallaxWakeGateway } from "./parallax-wake.ts";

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
// Per-user tokens (dashboard ws_tickets, CLI sessions, agent tokens) are
// verified with tandem_authenticate as the relay role, so each socket can be
// pinned to its workspace.
const dbUrl = process.env.TANDEM_EVENTS_DATABASE_URL ?? process.env.DATABASE_URL;
const authPool = dbUrl ? new pg.Pool({ connectionString: dbUrl, max: 4 }) : undefined;

const parallaxWake = authPool ? new ParallaxWakeGateway(async (hashes) => {
  const { rows } = await authPool.query<{ slot: number; pulse: string }>(
    "SELECT slot, pulse FROM parallax.wake_status($1::bytea[])", [hashes],
  );
  return rows;
}) : undefined;

const gateway = new EventsGateway(outbox, telemetryStore, {
  bootstrapToken: token,
  authenticate: authPool
    ? async (presented) => {
        const { rows } = await authPool.query(
          "SELECT principal_id::text, workspace_id::text, kind, scopes FROM tandem_authenticate($1)",
          [createHash("sha256").update(presented).digest()],
        );
        const r = rows[0];
        return r ? { kind: "principal", principalId: r.principal_id, workspaceId: r.workspace_id, tokenKind: r.kind, scopes: r.scopes } : null;
      }
    : undefined,
  eventAppender: authPool
    ? async ({ workspaceId, stream, type, actorId, payload }) => {
        const isUuid =
          typeof actorId === "string" &&
          /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(actorId);
        if (isUuid) {
          await authPool.query(
            "SELECT * FROM tandem_append_event_as($1::uuid, $2::text, NULL, $3::text, $4::uuid, $5::jsonb)",
            [workspaceId, stream, type, actorId, JSON.stringify(payload)],
          );
        } else {
          await authPool.query(
            "SELECT * FROM tandem_append_event_as($1::uuid, $2::text, NULL, $3::text, tandem_service_principal($4::text), $5::jsonb)",
            [workspaceId, stream, type, actorId ?? "arbiter", JSON.stringify(payload)],
          );
        }
      }
    : undefined,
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

server.on("upgrade", async (req, socket, head) => {
  const path = new URL(req.url ?? "/", "http://internal").pathname;
  if (path === "/api/parallax/v1/wake" && parallaxWake) {
    await parallaxWake.upgrade(req, socket, head);
    return;
  }
  const identity = path === "/api/events" ? await gateway.authorize(req) : null;
  if (!identity) {
    socket.end("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
    return;
  }
  gateway.handleUpgrade(req, socket, head, identity);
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
    parallaxWake?.close();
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
