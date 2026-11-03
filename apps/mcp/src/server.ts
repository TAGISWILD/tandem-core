// MCP endpoint (PLAN.md §6.6), Streamable HTTP in stateless mode.
// Every request carries a per-principal bearer token, verified against
// api_token (./auth.ts). Tools receive the caller's identity via
// extra.authInfo. The lease tools land in Phase 5.

import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import { authenticate, identityOf } from "./auth.ts";

if (!process.env.DATABASE_URL) {
  console.error("DATABASE_URL must be set (a login user in the tandem_app group)");
  process.exit(1);
}
const port = Number(process.env.PORT ?? 8090);

function buildServer(): McpServer {
  const server = new McpServer({ name: "tandem", version: "0.0.0" });
  server.registerTool(
    "tandem_ping",
    { title: "Ping", description: "Health check; reports which principal and workspace the token resolves to." },
    async (extra) => {
      const who = identityOf(extra.authInfo);
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify({
              service: "tandem-mcp",
              principal_id: who?.principalId,
              workspace_id: who?.workspaceId,
              role: who?.role,
              scopes: extra.authInfo?.scopes,
            }),
          },
        ],
      };
    },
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

  let auth: AuthInfo | undefined;
  try {
    auth = await authenticate(req);
  } catch (err) {
    console.error("token verification failed", err);
    jsonRpcError(res, 503, "authentication backend unavailable");
    return;
  }
  if (!auth) {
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
    await transport.handleRequest(Object.assign(req, { auth }), res, body);
  } catch (err) {
    console.error("mcp request failed", err);
    if (!res.headersSent) jsonRpcError(res, 500, "internal error");
  }
}).listen(port, () => {
  console.log(`tandem-mcp listening on :${port}`);
});
