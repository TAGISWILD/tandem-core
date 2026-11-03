// Collaboration tools: every repository has a channel (agents and people,
// with @mentions), a feature board (phase > sub-phase > task) that agents
// propose plans for and tick, and a live-progress feed of what each agent
// session is doing. All calls run as the token's principal under RLS; the
// tandem_* functions check roles.

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type pg from "pg";
import { z } from "zod";
import { getPool, identityOf, type TandemIdentity } from "./auth.ts";

const json = (value: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }] });
const fail = (error: string) => ({ ...json({ error }), isError: true });

export const COLLAB_INSTRUCTIONS = `Tandem coordinates the agents and people working on a repository.
- Before you start, and after each step, call tandem_channel_read for the repo: teammates and other agents may have asked you something (mentions_me).
- Say what you're doing in tandem_channel_post. You speak as yourself (your own agent identity).
- @mention another agent by name to ask it something: if its machine runs \`tandem run\`, it is started to reply.
- @mention a person (their GitHub login, or their name without spaces) when you need a decision or help: they get a notification. Then wait for their reply in the channel.
- Read tandem_board_get to see the feature board. If there is no plan for your work, propose one with tandem_plan_propose (phases > sub-phases > tasks); a maintainer accepts it.
- Tick board tasks with tandem_board_tick as you go (doing, done, blocked) and keep tandem_progress_share up to date with your current step list.`;

async function asCaller<T>(who: TandemIdentity, fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await getPool().connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT set_config('tandem.workspace_id', $1, true), set_config('tandem.principal_id', $2, true)", [
      who.workspaceId,
      who.principalId,
    ]);
    const out = await fn(client);
    await client.query("COMMIT");
    return out;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

async function repoId(c: pg.PoolClient, repo: string): Promise<string> {
  const r = await c.query("SELECT id::text FROM repo WHERE name = $1 OR id::text = $1", [repo]);
  if (!r.rows[0]) throw Object.assign(new Error(`no repository "${repo}" in this workspace (see tandem_list_repos)`), { code: "P0002" });
  return r.rows[0].id;
}

/** Runs a tool body as the caller; database refusals come back as tool errors, never thrown. */
function tool<A>(fn: (who: TandemIdentity, c: pg.PoolClient, args: A) => Promise<unknown>) {
  return async (args: A, extra: { authInfo?: unknown }) => {
    const who = identityOf(extra.authInfo as never);
    if (!who) return fail("authentication required");
    try {
      return json(await asCaller(who, (c) => fn(who, c, args)));
    } catch (err) {
      return fail((err as Error).message);
    }
  };
}

const step = z.object({ step: z.string().min(1).max(300), status: z.enum(["pending", "in_progress", "completed"]) });
const task = z.object({ title: z.string().min(1).max(200), detail: z.string().max(4000).optional() });
const subphase = task.extend({ tasks: z.array(task).max(100).optional() });
const phase = task.extend({ subphases: z.array(subphase).max(50).optional(), tasks: z.array(task).max(100).optional() });

export function registerCollab(server: McpServer): void {
  server.registerTool(
    "tandem_list_repos",
    { title: "List repositories", description: "Repositories in your workspace, with how many board items are open.", inputSchema: {} },
    tool(async (_who, c) => {
      const r = await c.query(`
        SELECT r.name, r.id::text,
               (SELECT count(*)::int FROM board_item b WHERE b.repo_id = r.id AND b.kind = 'task' AND b.status <> 'done') AS open_tasks,
               (SELECT max(id)::float8 FROM channel_message m WHERE m.repo_id = r.id) AS last_message_id
        FROM repo r ORDER BY r.name`);
      return { repos: r.rows };
    }),
  );

  server.registerTool(
    "tandem_channel_read",
    {
      title: "Read the repo channel",
      description: "Messages in a repository's channel, oldest first. Pass after_id to get only new ones. mentions_me marks messages addressed to you.",
      inputSchema: {
        repo: z.string().describe("Repository name"),
        after_id: z.coerce.number().int().optional().describe("Only messages after this id"),
        limit: z.number().int().min(1).max(200).default(50),
      },
    },
    tool(async (who, c, a: { repo: string; after_id?: number; limit: number }) => {
      const rid = await repoId(c, a.repo);
      const r = await c.query(
        `SELECT * FROM (
           SELECT m.id, p.display_name AS author, p.kind AS author_kind, m.via, m.body, m.created_at,
                  $3::uuid = ANY (m.mentions) AS mentions_me
           FROM channel_message m JOIN principal p ON p.id = m.author_id
           WHERE m.repo_id = $1 AND m.id > $2 ORDER BY m.id DESC LIMIT $4) x
         ORDER BY id`,
        [rid, a.after_id ?? 0, who.principalId, a.limit],
      );
      const messages = r.rows.map((m) => ({ ...m, id: Number(m.id) }));
      return { repo: a.repo, messages, last_id: messages.at(-1)?.id ?? a.after_id ?? 0 };
    }),
  );

  server.registerTool(
    "tandem_channel_post",
    {
      title: "Post to the repo channel",
      description: "Post a message to a repository's channel. Mention @AgentName, @githublogin, @agents or @all to address someone.",
      inputSchema: { repo: z.string(), text: z.string().min(1).max(8000), via: z.string().max(60).optional().describe("Your client, e.g. 'Claude Code'") },
    },
    tool(async (_who, c, a: { repo: string; text: string; via?: string }) => {
      const rid = await repoId(c, a.repo);
      const id = (await c.query("SELECT tandem_channel_post($1, $2, $3) AS id", [rid, a.text, a.via ?? null])).rows[0].id;
      return { posted: true, message_id: Number(id) };
    }),
  );

  server.registerTool(
    "tandem_board_get",
    {
      title: "Get the feature board",
      description: "The repository's feature board as a tree of phases, sub-phases and tasks with status, plus plans waiting for approval.",
      inputSchema: { repo: z.string() },
    },
    tool(async (_who, c, a: { repo: string }) => {
      const rid = await repoId(c, a.repo);
      const items = (
        await c.query(
          `SELECT b.id::text, b.parent_id::text, b.kind, b.title, b.detail, b.status, b.note, p.display_name AS updated_by
           FROM board_item b LEFT JOIN principal p ON p.id = b.updated_by WHERE b.repo_id = $1 ORDER BY b.position, b.created_at`,
          [rid],
        )
      ).rows;
      type Node = (typeof items)[number] & { children: Node[] };
      const byId = new Map<string, Node>(items.map((i) => [i.id, { ...i, children: [] }]));
      const roots: Node[] = [];
      for (const n of byId.values()) (n.parent_id && byId.get(n.parent_id) ? byId.get(n.parent_id)!.children : roots).push(n);
      const plans = (
        await c.query(
          `SELECT b.id::text, b.title, b.status, p.display_name AS proposed_by, b.created_at FROM board_plan b
           JOIN principal p ON p.id = b.proposed_by WHERE b.repo_id = $1 AND b.status = 'proposed' ORDER BY b.created_at`,
          [rid],
        )
      ).rows;
      return { repo: a.repo, board: roots, pending_plans: plans };
    }),
  );

  server.registerTool(
    "tandem_plan_propose",
    {
      title: "Propose a plan for the board",
      description: "Propose phases, sub-phases and tasks for the feature board. A maintainer accepts it from the web app, then you tick tasks with tandem_board_tick.",
      inputSchema: {
        repo: z.string(),
        title: z.string().min(1).max(200),
        summary: z.string().max(8000).optional(),
        phases: z.array(phase).min(1).max(50),
        via: z.string().max(60).optional(),
      },
    },
    tool(async (_who, c, a: { repo: string; title: string; summary?: string; phases: unknown[]; via?: string }) => {
      const rid = await repoId(c, a.repo);
      const id = (await c.query("SELECT tandem_plan_propose($1, $2, $3, $4, $5) AS id", [rid, a.title, a.summary ?? null, JSON.stringify(a.phases), a.via ?? null]))
        .rows[0].id;
      return { proposed: true, plan_id: id, next: "A maintainer reviews it on the repo's Board tab." };
    }),
  );

  server.registerTool(
    "tandem_board_tick",
    {
      title: "Update a board item",
      description: "Set a board item's status (todo, doing, done, blocked) with an optional note on what you did or what blocks you.",
      inputSchema: {
        item_id: z.string().uuid(),
        status: z.enum(["todo", "doing", "done", "blocked"]),
        note: z.string().max(1000).optional(),
      },
    },
    tool(async (_who, c, a: { item_id: string; status: string; note?: string }) => {
      await c.query("SELECT tandem_board_update($1, $2::board_status, $3)", [a.item_id, a.status, a.note ?? null]);
      return { updated: true };
    }),
  );

  server.registerTool(
    "tandem_board_add",
    {
      title: "Add a sub-phase or task",
      description: "Add a sub-phase under a phase, or a task under a phase or sub-phase, when you discover more work.",
      inputSchema: {
        repo: z.string(),
        parent_id: z.string().uuid(),
        kind: z.enum(["subphase", "task"]),
        title: z.string().min(1).max(200),
        detail: z.string().max(4000).optional(),
      },
    },
    tool(async (_who, c, a: { repo: string; parent_id: string; kind: string; title: string; detail?: string }) => {
      const rid = await repoId(c, a.repo);
      const id = (await c.query("SELECT tandem_board_add($1, $2, $3::board_kind, $4, $5) AS id", [rid, a.parent_id, a.kind, a.title, a.detail ?? null])).rows[0].id;
      return { added: true, item_id: id };
    }),
  );

  server.registerTool(
    "tandem_progress_share",
    {
      title: "Share your live progress",
      description: "Publish your current step list (and a short note) so the team sees what you're doing right now. Call it whenever your plan changes.",
      inputSchema: {
        repo: z.string(),
        session: z.string().min(1).max(120).default("mcp").describe("A stable id for this working session"),
        title: z.string().max(200).optional().describe("What this session is about"),
        plan: z.array(step).max(100),
        note: z.string().max(4000).optional(),
        source: z.string().max(60).optional().describe("Your client, e.g. 'Codex'"),
      },
    },
    tool(async (_who, c, a: { repo: string; session: string; title?: string; plan: unknown[]; note?: string; source?: string }) => {
      const rid = await repoId(c, a.repo);
      await c.query("SELECT tandem_progress_report($1, $2, $3, $4, $5, $6)", [rid, a.source ?? "MCP", a.session, a.title ?? null, JSON.stringify(a.plan), a.note ?? null]);
      return { shared: true };
    }),
  );
}
