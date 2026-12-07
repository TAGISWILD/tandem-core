import { sqlError } from "@/lib/app";
import { tx } from "@/lib/db";
import { HttpError, handler, json, readJson } from "@/lib/http";
import { newSecret, sha256 } from "@/lib/secrets";

/**
 * Token API for the CLI (`tandem watch`, `tandem msg`) and scripts:
 * POST /api/v1/<action> with `Authorization: Bearer <cli, agent or personal token>`.
 * Browser sessions are refused here; they use /api/app.
 */
type Body = Record<string, unknown>;
type Who = { principalId: string; workspaceId: string; kind: string; scopes: string[] };

async function bearer(req: Request): Promise<Who> {
  const h = req.headers.get("authorization") ?? "";
  const token = h.startsWith("Bearer ") ? h.slice(7).trim() : "";
  if (!token) throw new HttpError(401, "unauthenticated", "send Authorization: Bearer <token>");
  const row = (await tx(async (c) => (await c.query("SELECT * FROM tandem_authenticate($1)", [sha256(token)])).rows[0])) as
    | { principal_id: string; workspace_id: string; kind: string; scopes: string[] }
    | undefined;
  if (!row || ["web_session", "ws_ticket"].includes(row.kind)) throw new HttpError(401, "unauthenticated", "invalid or expired token");
  return { principalId: row.principal_id, workspaceId: row.workspace_id, kind: row.kind, scopes: row.scopes };
}

const str = (b: Body, k: string, max: number, required = true): string | null => {
  const v = b[k];
  if (typeof v !== "string" || !v.trim()) {
    if (required) throw new HttpError(400, "invalid", `${k} is required`);
    return null;
  }
  return v.slice(0, max);
};

const actions: Record<string, (who: Who, b: Body) => Promise<unknown>> = {
  /** Which workspace and repos this token sees; `remote` (a clone URL) resolves to a repo. */
  whoami: async (who, b) =>
    as(who, async (c) => {
      const me = (await c.query("SELECT * FROM tandem_my_account()")).rows[0];
      const ws = (await c.query("SELECT slug::text FROM workspace")).rows[0];
      const repos = (await c.query("SELECT name FROM repo ORDER BY name")).rows.map((r) => r.name);
      // Agents this machine answers for: the caller's own, plus any without an owner.
      const agents = (await c.query("SELECT display_name FROM tandem_agents() WHERE owner_id IS NULL OR owner_id = $1", [who.principalId])).rows.map((r) => r.display_name);
      const remote = typeof b.remote === "string" ? b.remote : "";
      const m = /\/git\/([a-z0-9-]+)\/([a-z0-9-]+?)(?:\.git)?\/?$/.exec(remote);
      return {
        principal: { id: who.principalId, name: me?.display_name, kind: who.kind },
        workspace: ws?.slug,
        repos,
        agents,
        repo: m && m[1] === ws?.slug && repos.includes(m[2]) ? m[2] : null,
      };
    }),

  progress: async (who, b) =>
    as(who, async (c) => {
      const repo = await repoId(c, str(b, "repo", 63)!);
      const plan = Array.isArray(b.plan) ? b.plan.slice(0, 100).map((s) => ({ step: String((s as Body).step ?? "").slice(0, 300), status: String((s as Body).status ?? "pending").slice(0, 20) })) : [];
      const changed = (
        await c.query("SELECT tandem_progress_report($1, $2, $3, $4, $5, $6, $7) AS changed", [
          repo,
          str(b, "source", 60),
          str(b, "session", 120),
          str(b, "title", 200, false),
          JSON.stringify(plan),
          str(b, "note", 4000, false),
          str(b, "thinking", 8000, false),
        ])
      ).rows[0].changed;
      return { ok: true, changed };
    }),

  "channel.post": async (who, b) =>
    as(who, async (c) => {
      const repo = await repoId(c, str(b, "repo", 63)!);
      const id = (await c.query("SELECT tandem_channel_post($1, $2, $3) AS id", [repo, str(b, "text", 8000), str(b, "via", 60, false)])).rows[0].id;
      return { ok: true, message_id: Number(id) };
    }),

  board: async (who, b) =>
    as(who, async (c) => {
      const repo = await repoId(c, str(b, "repo", 63)!);
      const items = (
        await c.query(
          "SELECT id::text, parent_id::text, kind, title, status, note FROM board_item WHERE repo_id = $1 ORDER BY position, created_at",
          [repo],
        )
      ).rows;
      const byId = new Map(items.map((i) => [i.id, { ...i, children: [] as unknown[] }]));
      const roots: unknown[] = [];
      for (const n of byId.values()) (n.parent_id && byId.get(n.parent_id) ? byId.get(n.parent_id)!.children : roots).push(n);
      const plans = (
        await c.query(
          `SELECT b.id::text, b.title, p.display_name AS proposed_by FROM board_plan b JOIN principal p ON p.id = b.proposed_by
           WHERE b.repo_id = $1 AND b.status = 'proposed' ORDER BY b.created_at`,
          [repo],
        )
      ).rows;
      return { board: roots, pending_plans: plans };
    }),

  /** Accepted plans nobody has started yet, with their tasks, for `tandem run`. */
  "plans.ready": async (who, b) =>
    as(who, async (c) => {
      const repo = await repoId(c, str(b, "repo", 63)!);
      const plans = (
        await c.query(
          "SELECT id::text, title, summary, proposed_by, proposer_kind, decided_at FROM tandem_plans_ready($1)",
          [repo],
        )
      ).rows;
      for (const pl of plans) {
        pl.items = (
          await c.query(
            `SELECT i.id::text, i.kind, i.title, i.status, par.title AS parent FROM board_item i
             LEFT JOIN board_item par ON par.id = i.parent_id WHERE i.plan_id = $1 ORDER BY i.created_at`,
            [pl.id],
          )
        ).rows;
      }
      return { plans };
    }),

  "plan.claim": async (who, b) =>
    as(who, async (c) => {
      const ok = (await c.query("SELECT tandem_plan_claim($1, $2) AS ok", [str(b, "plan_id", 40), str(b, "runner", 120)])).rows[0].ok;
      return { claimed: ok };
    }),

  "plan.run": async (who, b) =>
    as(who, async (c) => {
      const status = b.status === null ? null : str(b, "status", 20);
      await c.query("SELECT tandem_plan_run_update($1, $2, $3)", [str(b, "plan_id", 40), status, str(b, "note", 2000, false)]);
      return { ok: true };
    }),

  /** @mentions of these agents that no machine has answered yet (for `tandem run`). */
  "mentions.pending": async (who, b) =>
    as(who, async (c) => {
      const repo = await repoId(c, str(b, "repo", 63)!);
      const agents = Array.isArray(b.agents) ? b.agents.filter((a) => typeof a === "string").slice(0, 20) : [];
      const r = await c.query("SELECT * FROM tandem_mentions_pending($1, $2)", [repo, agents]);
      return { mentions: r.rows.map((m) => ({ ...m, message_id: Number(m.message_id) })) };
    }),

  "mention.claim": async (who, b) =>
    as(who, async (c) => {
      const ok = (await c.query("SELECT tandem_mention_claim($1, $2, $3) AS ok", [Number(b.message_id), str(b, "agent_id", 40), str(b, "runner", 120)])).rows[0].ok;
      return { claimed: ok };
    }),

  /** Messages that mention you (any repo in this workspace) after a message id. */
  inbox: async (who, b) =>
    as(who, async (c) => {
      const r = await c.query(
        `SELECT m.id, r.name AS repo, p.display_name AS author, p.kind AS author_kind, m.body, m.created_at
         FROM channel_message m JOIN repo r ON r.id = m.repo_id JOIN principal p ON p.id = m.author_id
         WHERE $1::uuid = ANY (m.mentions) AND m.id > $2 ORDER BY m.id LIMIT 50`,
        [who.principalId, Number(b.after_id) || 0],
      );
      return { messages: r.rows.map((m) => ({ ...m, id: Number(m.id) })) };
    }),

  /** `tandem run` / `tandem watch` report this machine to Mission Control's Fleet. */
  heartbeat: async (who, b) =>
    as(who, async (c) => {
      const num = (v: unknown) => (Number.isFinite(Number(v)) ? Number(v) : 0);
      const agents = Array.isArray(b.agents) ? b.agents.filter((a) => typeof a === "string").map((a) => (a as string).slice(0, 40)).slice(0, 10) : [];
      const mode = b.mode === "watch" ? "watch" : "run";
      await c.query("SELECT tandem_machine_heartbeat($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)", [
        str(b, "machine_id", 64), str(b, "host", 80), str(b, "os", 20), str(b, "arch", 20),
        num(b.cpu), num(b.memory), agents, mode, str(b, "repo", 63, false), str(b, "busy", 200, false),
      ]);
      return { ok: true };
    }),

  /**
   * A 4-hour token for one of your agents, so the agent `tandem run` starts
   * pushes and calls MCP as itself. Revoke it with agent.session_end.
   */
  "agent.session": async (who, b) =>
    as(who, async (c) => {
      const name = str(b, "agent", 40)!;
      const agent = (await c.query("SELECT principal_id::text FROM tandem_agents() WHERE lower(display_name) = lower($1)", [name])).rows[0];
      if (!agent) throw new HttpError(404, "not_found", `no agent named "${name}" in this workspace`);
      const secret = newSecret("tdm_agent");
      const t = (await c.query("SELECT * FROM tandem_agent_run_token($1, $2, $3)", [agent.principal_id, secret.hash, str(b, "label", 80, false) ?? "tandem run"])).rows[0];
      return { token: secret.value, token_id: t.token_id, agent_id: agent.principal_id, expires_at: t.expires_at };
    }),

  "agent.session_end": async (who, b) =>
    as(who, async (c) => {
      await c.query("SELECT tandem_agent_token_revoke($1)", [str(b, "token_id", 40)]);
      return { ok: true };
    }),

  "channel.read": async (who, b) =>
    as(who, async (c) => {
      const repo = await repoId(c, str(b, "repo", 63)!);
      const after = Number(b.after_id) || 0;
      const r = await c.query(
        `SELECT * FROM (SELECT m.id, p.display_name AS author, p.kind AS author_kind, m.via, m.body, m.created_at,
                $3::uuid = ANY (m.mentions) AS mentions_me
         FROM channel_message m JOIN principal p ON p.id = m.author_id
         WHERE m.repo_id = $1 AND m.id > $2 ORDER BY m.id DESC LIMIT 100) x ORDER BY id`,
        [repo, after, who.principalId],
      );
      return { messages: r.rows.map((m) => ({ ...m, id: Number(m.id) })) };
    }),
};

function as<T>(who: Who, fn: Parameters<typeof tx<T>>[0]): Promise<T> {
  return tx(fn, { workspaceId: who.workspaceId, principalId: who.principalId });
}

async function repoId(c: import("pg").PoolClient, name: string): Promise<string> {
  const r = await c.query("SELECT id::text FROM repo WHERE name = $1", [name]);
  if (!r.rows[0]) throw new HttpError(404, "not_found", `no repository "${name}" in this workspace`);
  return r.rows[0].id;
}

export async function POST(req: Request, { params }: { params: Promise<{ action: string }> }): Promise<Response> {
  const { action } = await params;
  return handler(async (r) => {
    const fn = actions[action];
    if (!fn) throw new HttpError(404, "not_found", "unknown action");
    const who = await bearer(r);
    const body = await readJson<Body>(r, 64 * 1024).catch((e) => {
      if (e instanceof HttpError && e.code === "too_large") throw e;
      return {} as Body;
    });
    try {
      return json(await fn(who, body));
    } catch (err) {
      if (err instanceof HttpError) throw err;
      sqlError(err);
    }
  })(req);
}
