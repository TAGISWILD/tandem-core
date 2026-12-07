// MCP tool registry. A fresh server is built per request (stateless
// Streamable HTTP); authentication happens before this, in server.ts.

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { identityOf, getPool } from "./auth.ts";
import { fetchPublication } from "./parallax.ts";
import { COMPONENT_NAMES, TOKEN_GROUPS, component, componentList, designTokens } from "./cinnabar.ts";
import { COLLAB_INSTRUCTIONS, registerCollab } from "./collab.ts";

const json = (value: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }] });

export function buildServer(): McpServer {
  const server = new McpServer({ name: "tandem", version: "0.1.0" }, { instructions: COLLAB_INSTRUCTIONS });
  registerCollab(server);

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

  server.registerTool(
    "tandem_claim_entity",
    {
      title: "Claim entity lease",
      description: "Acquires an advisory lease on AST entities in the specified repository.",
      inputSchema: {
        repo_id: z.string().describe("Repository UUID"),
        entity_keys: z.array(z.string()).describe("Array of entity keys to claim"),
        mode: z.enum(["exclusive", "shared"]).default("exclusive").describe("Lease mode: exclusive or shared"),
        ttl_s: z.number().int().min(1).max(900).default(300).describe("Lease duration in seconds (1..900)"),
        base_commit: z.string().describe("Base commit SHA where entity version was read"),
        task_id: z.string().optional().describe("Associated task UUID"),
        all_or_nothing: z.boolean().default(false).describe("If true, all leases must be granted or none are granted"),
      },
    },
    async ({ repo_id, entity_keys, mode, ttl_s, base_commit, task_id, all_or_nothing }, extra) => {
      const who = identityOf(extra.authInfo);
      if (!who) {
        return json({
          granted: [],
          denied: entity_keys,
          reason: "DB_UNAVAILABLE",
          error: "authentication required or database unreachable",
        });
      }
      try {
        const pool = getPool();
        const client = await pool.connect();
        try {
          await client.query("BEGIN");
          await client.query(
            "SELECT set_config('tandem.workspace_id', $1, true), set_config('tandem.principal_id', $2, true)",
            [who.workspaceId, who.principalId]
          );
          const { rows } = await client.query(
            "SELECT * FROM tandem_claim_entity($1::uuid, $2::text[], $3::text, $4::int, $5::text, $6::uuid, $7::boolean)",
            [repo_id, entity_keys, mode, ttl_s, base_commit, task_id ?? null, all_or_nothing]
          );
          await client.query("COMMIT");
          return json({
            claims: rows,
            granted: rows.filter((r: any) => r.granted).map((r: any) => r.entity_key),
            denied: rows.filter((r: any) => !r.granted).map((r: any) => r.entity_key),
          });
        } catch (err: any) {
          await client.query("ROLLBACK").catch(() => {});
          return json({
            granted: [],
            denied: entity_keys,
            reason: "DB_ERROR",
            error: err.message,
          });
        } finally {
          client.release();
        }
      } catch (err: any) {
        // Hard fail-closed: Never grant placeholder leases when the database is unreachable
        return json({
          granted: [],
          denied: entity_keys,
          reason: "DB_UNAVAILABLE",
          error: err.message,
        });
      }
    }
  );

  server.registerTool(
    "tandem_get_publication",
    {
      title: "Get Parallax publication",
      description: "Read the current fields you can access on one published Parallax card.",
      inputSchema: { publication_id: z.uuid() },
    },
    async ({ publication_id }, extra) => fetchPublication("publications/" + publication_id, extra.authInfo),
  );

  server.registerTool(
    "tandem_search_publications",
    {
      title: "Search Parallax publications",
      description: "Search the Parallax card fields you can access in the current workspace.",
      inputSchema: {
        q: z.string().trim().min(1).max(200),
        title_only: z.boolean().default(false),
        limit: z.number().int().min(1).max(100).default(50),
        offset: z.number().int().min(0).max(2_147_483_647).default(0),
      },
    },
    async ({ q, title_only, limit, offset }, extra) => fetchPublication("search", extra.authInfo, new URLSearchParams({
      q, title_only: String(title_only), limit: String(limit), offset: String(offset),
    })),
  );

  return server;
}
