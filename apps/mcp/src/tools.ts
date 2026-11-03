// MCP tool registry. A fresh server is built per request (stateless
// Streamable HTTP); authentication happens before this, in server.ts.

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { identityOf } from "./auth.ts";
import { COMPONENT_NAMES, TOKEN_GROUPS, component, componentList, designTokens } from "./cinnabar.ts";

const json = (value: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }] });

export function buildServer(): McpServer {
  const server = new McpServer({ name: "tandem", version: "0.1.0" });

  server.registerTool(
    "tandem_ping",
    { title: "Ping", description: "Health check; reports which principal and workspace the token resolves to." },
    async (extra) => {
      const who = identityOf(extra.authInfo);
      return json({
        service: "tandem-mcp",
        principal_id: who?.principalId,
        workspace_id: who?.workspaceId,
        role: who?.role,
        scopes: extra.authInfo?.scopes,
      });
    },
  );

  server.registerTool(
    "tandem_get_design_tokens",
    {
      title: "Cinnabar design tokens",
      description:
        "Cinnabar's native token palette (Sindoor #F2542D, Obsidian #0B0B0D, Graphite #16161A, Paper #F7F7F5), " +
        "typography (Parkinsans + JetBrains Mono), spacing, radii, motion and sizing, with CSS variable names and OKLCH. " +
        "Use these instead of literal values; the compliance gate rejects rogue CSS.",
      inputSchema: { group: z.enum(TOKEN_GROUPS).optional().describe("Return a single group instead of everything") },
    },
    async ({ group }) => json(designTokens(group)),
  );

  server.registerTool(
    "tandem_get_component",
    {
      title: "Cinnabar component blueprint",
      description:
        "TypeScript AST blueprint for a Cinnabar primitive from @tandem/cinnabar-ui: props interface (types, defaults, docs), " +
        "JSX element tree, class names, the tokens its CSS uses, states, accessibility notes, and full TSX and CSS source. " +
        "Omit `name` to list the 9 primitives.",
      inputSchema: { name: z.enum(COMPONENT_NAMES).optional().describe("Component to fetch") },
    },
    async ({ name }) => json(name ? component(name) : { components: componentList(), import: '@tandem/cinnabar-ui' }),
  );

  return server;
}
