// MCP endpoint (PLAN.md §6.6), Streamable HTTP in stateless mode.
// Phase 1 exposes only `tandem_ping` so the ingress handshake can be verified;
// the lease tools land in Phase 5.

import { createHash, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";

const token = process.env.TANDEM_BOOTSTRAP_TOKEN ?? "";
if (token.length < 32) {
  console.error("TANDEM_BOOTSTRAP_TOKEN must be set (at least 32 characters)");
  process.exit(1);
}
const tokenDigest = createHash("sha256").update(token).digest();
const port = Number(process.env.PORT ?? 8090);

function authorized(req: IncomingMessage): boolean {
  const header = req.headers.authorization ?? "";
  if (!header.startsWith("Bearer ")) return false;
  const presented = createHash("sha256").update(header.slice("Bearer ".length)).digest();
  return timingSafeEqual(presented, tokenDigest);
}

function buildServer(): McpServer {
  const server = new McpServer({ name: "tandem", version: "0.0.0" });
  server.registerTool(
    "tandem_ping",
    { title: "Ping", description: "Health check for the Tandem MCP endpoint." },
    async () => ({
      content: [{ type: "text", text: JSON.stringify({ service: "tandem-mcp", phase: 1 }) }],
    }),
  );
  return server;
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

function jsonRpcError(res: ServerResponse, status: number, message: string): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify({ jsonrpc: "2.0", error: { code: -32000, message }, id: null }));
}

createServer(async (req, res) => {
  const path = new URL(req.url ?? "/", "http://internal").pathname;

  if (path === "/healthz") {
    res.writeHead(200, { "content-type": "text/plain" }).end("ok\n");
    return;
  }
  if (path !== "/mcp" && path !== "/mcp/") {
    res.writeHead(404).end();
    return;
  }
  if (!authorized(req)) {
    res.setHeader("www-authenticate", 'Bearer realm="tandem"');
    jsonRpcError(res, 401, "authentication required");
    return;
  }
  // Stateless mode: no sessions, so there is no SSE stream to GET or session to DELETE.
  if (req.method !== "POST") {
    jsonRpcError(res, 405, "method not allowed");
    return;
  }

  let body: unknown;
  try {
    body = await readJson(req);
  } catch {
    jsonRpcError(res, 400, "invalid JSON");
    return;
  }

  const server = buildServer();
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
  res.on("close", () => {
    void transport.close();
    void server.close();
  });
  try {
    await server.connect(transport);
    await transport.handleRequest(req, res, body);
  } catch (err) {
    console.error("mcp request failed", err);
    if (!res.headersSent) jsonRpcError(res, 500, "internal error");
  }
}).listen(port, () => {
  console.log(`tandem-mcp listening on :${port}`);
});
