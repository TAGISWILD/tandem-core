// PLACEHOLDER — Antigravity owns the real /api/events gateway (PLAN.md §9).
// This stub accepts an authenticated upgrade and sends one hello frame so the
// edge's WebSocket routing can be tested before the broker lands.

import { createHash, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import type { IncomingMessage } from "node:http";
import { WebSocketServer } from "ws";

const token = process.env.TANDEM_BOOTSTRAP_TOKEN ?? "";
if (token.length < 32) {
  console.error("TANDEM_BOOTSTRAP_TOKEN must be set (at least 32 characters)");
  process.exit(1);
}
const tokenDigest = createHash("sha256").update(token).digest();
const port = Number(process.env.PORT ?? 8080);

function authorized(req: IncomingMessage): boolean {
  const header = req.headers.authorization ?? "";
  if (!header.startsWith("Bearer ")) return false;
  const presented = createHash("sha256").update(header.slice("Bearer ".length)).digest();
  return timingSafeEqual(presented, tokenDigest);
}

const wss = new WebSocketServer({ noServer: true });
wss.on("connection", (socket) => {
  socket.send(JSON.stringify({ type: "gateway.hello", placeholder: true }));
});

const server = createServer((req, res) => {
  if (req.url === "/healthz") {
    res.writeHead(200, { "content-type": "text/plain" }).end("ok\n");
    return;
  }
  res.writeHead(426, { "content-type": "text/plain" }).end("upgrade required\n");
});

server.on("upgrade", (req, socket, head) => {
  const path = new URL(req.url ?? "/", "http://internal").pathname;
  if (path !== "/api/events" || !authorized(req)) {
    socket.end("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
    return;
  }
  wss.handleUpgrade(req, socket, head, (ws) => wss.emit("connection", ws, req));
});

server.listen(port, () => {
  console.log(`events-gw (placeholder) listening on :${port}`);
});
