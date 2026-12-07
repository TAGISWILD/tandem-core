import type { PoolClient } from "pg";
import { AGENT_SCOPES, asSession, sqlError } from "@/lib/app";
import { tx } from "@/lib/db";
import { HttpError, assertSameOrigin, handler, json, readJson } from "@/lib/http";
import { rpConfig } from "@/lib/rp";
import { newSecret } from "@/lib/secrets";
import { getSession, issueWebSession, setSessionCookie, clearSessionCookie, type Session } from "@/lib/session";

type Body = Record<string, unknown>;
type Ctx = { session: Session; body: Body; c: PoolClient };
type Result = { body: unknown; session?: { token: string } ; clear?: boolean };

const str = (b: Body, k: string, max = 200): string => {
  const v = b[k];
  if (typeof v !== "string" || !v.trim()) throw new HttpError(400, "invalid", `${k} is required`);
  return v.trim().slice(0, max);
};
const ROLES = ["owner", "admin", "maintainer", "viewer"];
const role = (b: Body): string => {
  const r = str(b, "role", 20);
  if (!ROLES.includes(r)) throw new HttpError(400, "invalid", "unknown role");
  return r;
};
const days = (b: Body, def: number, allowed: number[]): number => {
  const d = b.days === undefined ? def : Number(b.days);
  if (!allowed.includes(d)) throw new HttpError(400, "invalid", `days must be one of ${allowed.join(", ")}`);
  return d;
};

/**
 * Every signed-in change in the app, as POST /api/app/<action>. The tandem_*
 * functions check the caller's live role; this layer validates input and
 * mints secrets (shown once, stored only as hashes).
 */
const actions: Record<string, (x: Ctx) => Promise<Result>> = {
  "repo.create": async ({ c, body }) => {
    const name = str(body, "name", 63).toLowerCase();
    const id = (await c.query("SELECT tandem_repo_create($1) AS id", [name])).rows[0].id;
    return { body: { id, name } };
  },

  "member.role": async ({ c, body }) => {
    await c.query("SELECT tandem_member_set_role($1, $2)", [str(body, "principal_id"), role(body)]);
    return { body: { ok: true } };
  },
  "member.remove": async ({ c, body, session }) => {
    const who = str(body, "principal_id");
    await c.query("SELECT tandem_member_remove($1)", [who]);
    return { body: { ok: true, left: who === session.principalId } };
  },

  "invite.create": async ({ c, body }) => {
    const code = newSecret("tdm_inv");
    const d = days(body, 7, [1, 7, 30]);
    await c.query("SELECT tandem_invite_create($1, $2, make_interval(days => $3))", [code.hash, role(body), d]);
    return { body: { url: `${rpConfig().origin}/register?invite=${code.value}`, days: d } };
  },
  "invite.revoke": async ({ c, body }) => {
    await c.query("SELECT tandem_invite_revoke($1)", [str(body, "id")]);
    return { body: { ok: true } };
  },

  "agent.create": async ({ c, body, session }) => {
    const agentId = (await c.query("SELECT tandem_agent_create($1) AS id", [str(body, "name", 40)])).rows[0].id;
    const token = await agentToken(c, session, agentId, "created with the agent");
    return { body: { agent_id: agentId, token } };
  },
  "agent.token": async ({ c, body, session }) => {
    const label = typeof body.label === "string" && body.label.trim() ? body.label.trim().slice(0, 80) : null;
    return { body: { token: await agentToken(c, session, str(body, "agent_id"), label) } };
  },
  "agent.token_revoke": async ({ c, body }) => {
    await c.query("SELECT tandem_agent_token_revoke($1)", [str(body, "token_id")]);
    return { body: { ok: true } };
  },
  "agent.owner": async ({ c, body }) => {
    await c.query("SELECT tandem_agent_set_owner($1, $2)", [str(body, "agent_id", 40), str(body, "owner_id", 40)]);
    return { body: { ok: true } };
  },
  "agent.remove": async ({ c, body }) => {
    await c.query("SELECT tandem_member_remove($1)", [str(body, "agent_id")]);
    return { body: { ok: true } };
  },

  // Personal access tokens: a git password (and MCP bearer) for you.
  "token.create": async ({ c, body, session }) => {
    const secret = newSecret("tdm_pat");
    const d = days(body, 90, [30, 90, 365]);
    const scopes = body.write === false ? ["git:read"] : ["git:read", "git:write", "mcp:lease", "events:read"];
    await c.query(
      `SELECT * FROM tandem_issue_token($1, $2, 'pat', $3, $4, $2, make_interval(days => $5), NULL, NULL, $6)`,
      [session.workspaceId, session.principalId, secret.hash, scopes, d, str(body, "label", 80)],
    );
    return { body: { token: secret.value, days: d } };
  },
  "token.revoke": async ({ c, body }) => {
    const ok = (await c.query("SELECT tandem_revoke_token($1) AS ok", [str(body, "token_id")])).rows[0].ok;
    if (!ok) throw new HttpError(404, "not_found", "token not found");
    return { body: { ok: true } };
  },

  "passkey.remove": async ({ c, body }) => {
    const ok = (await c.query("SELECT tandem_webauthn_remove($1) AS ok", [str(body, "id")])).rows[0].ok;
    if (!ok) throw new HttpError(404, "not_found", "passkey not found");
    return { body: { ok: true } };
  },

  "workspace.rename": async ({ c, body }) => {
    await c.query("SELECT tandem_workspace_rename($1)", [str(body, "name", 80)]);
    return { body: { ok: true } };
  },

  "onboarding.dismiss": async ({ c, body }) => {
    await c.query("SELECT tandem_onboarding_dismiss($1)", [body.dismissed !== false]);
    return { body: { ok: true } };
  },

  // Collaboration (each repo's channel and board)
  "channel.post": async ({ c, body }) => {
    const id = (await c.query("SELECT tandem_channel_post($1, $2, 'web') AS id", [await repoByName(c, body), str(body, "text", 8000)])).rows[0].id;
    return { body: { id: Number(id) } };
  },
  "board.add": async ({ c, body }) => {
    const kind = str(body, "kind", 10);
    if (!["phase", "subphase", "task"].includes(kind)) throw new HttpError(400, "invalid", "unknown kind");
    const parent = typeof body.parent_id === "string" && body.parent_id ? body.parent_id : null;
    const id = (await c.query("SELECT tandem_board_add($1, $2, $3::board_kind, $4) AS id", [await repoByName(c, body), parent, kind, str(body, "title", 200)])).rows[0].id;
    return { body: { id } };
  },
  "board.update": async ({ c, body }) => {
    const status = typeof body.status === "string" ? body.status : null;
    if (status && !["todo", "doing", "done", "blocked"].includes(status)) throw new HttpError(400, "invalid", "unknown status");
    const title = typeof body.title === "string" ? body.title.slice(0, 200) : null;
    await c.query("SELECT tandem_board_update($1, $2::board_status, NULL, $3)", [str(body, "item_id", 40), status, title]);
    return { body: { ok: true } };
  },
  "board.delete": async ({ c, body }) => {
    await c.query("SELECT tandem_board_delete($1)", [str(body, "item_id", 40)]);
    return { body: { ok: true } };
  },
  "plan.decide": async ({ c, body }) => {
    const n = (await c.query("SELECT tandem_plan_decide($1, $2) AS n", [str(body, "plan_id", 40), body.accept === true])).rows[0].n;
    return { body: { items: n } };
  },
  "plan.rerun": async ({ c, body }) => {
    await c.query("SELECT tandem_plan_run_update($1, NULL)", [str(body, "plan_id", 40)]);
    return { body: { ok: true } };
  },
  // Turn an agent session's live step list into a plan proposal (one phase).
  "plan.from_progress": async ({ c, body }) => {
    const repo = await repoByName(c, body);
    const row = (
      await c.query(
        `SELECT a.title, a.plan, a.source, p.display_name FROM agent_progress a JOIN principal p ON p.id = a.principal_id
         WHERE a.repo_id = $1 AND a.principal_id = $2 AND a.source = $3 AND a.session_key = $4`,
        [repo, str(body, "principal_id", 40), str(body, "source", 60), str(body, "session", 120)],
      )
    ).rows[0];
    if (!row || !row.plan.length) throw new HttpError(404, "not_found", "that session has no plan to propose");
    const title = (row.title ?? `${row.display_name}'s ${row.source} plan`).slice(0, 200);
    const tree = [{ title, tasks: row.plan.map((s: { step: string }) => ({ title: s.step.slice(0, 200) })) }];
    const id = (await c.query("SELECT tandem_plan_propose($1, $2, NULL, $3, $4) AS id", [repo, title, JSON.stringify(tree), row.source])).rows[0].id;
    return { body: { plan_id: id } };
  },

  "inbox.read": async ({ c, body }) => {
    await c.query("SELECT tandem_inbox_mark_read($1)", [Number(body.upto) || 0]);
    return { body: { ok: true } };
  },
  "inbox.count": async ({ c, session }) => {
    const r = await c.query(
      `SELECT count(*)::int AS n, max(m.id)::float8 AS latest,
              (SELECT json_build_object('author', p.display_name, 'repo', r.name, 'body', left(m2.body, 200))
               FROM channel_message m2 JOIN principal p ON p.id = m2.author_id JOIN repo r ON r.id = m2.repo_id
               WHERE $1::uuid = ANY (m2.mentions) ORDER BY m2.id DESC LIMIT 1) AS last
       FROM channel_message m WHERE $1::uuid = ANY (m.mentions)
         AND m.id > coalesce((SELECT last_read_id FROM channel_read_state), 0)`,
      [session.principalId],
    );
    return { body: r.rows[0] };
  },

  "session.logout": async ({ c, session }) => {
    await c.query("SELECT tandem_revoke_token($1)", [session.tokenId]);
    return { body: { ok: true }, clear: true };
  },
};

async function repoByName(c: PoolClient, body: Body): Promise<string> {
  const r = await c.query("SELECT id::text FROM repo WHERE name = $1", [str(body, "repo", 63)]);
  if (!r.rows[0]) throw new HttpError(404, "not_found", "repository not found");
  return r.rows[0].id;
}

async function agentToken(c: PoolClient, session: Session, agentId: string, label: string | null): Promise<string> {
  const secret = newSecret("tdm_agent");
  await c.query(
    `SELECT * FROM tandem_issue_token($1, $2, 'agent', $3, $4, $5, NULL, NULL, NULL, $6)`,
    [session.workspaceId, agentId, secret.hash, AGENT_SCOPES, session.principalId, label],
  );
  return secret.value;
}

/** Workspace switching and creation start a new session, so they live outside asSession. */
async function switchTo(session: Session, slug: string): Promise<Result> {
  const token = await tx(
    async (c) => {
      const ws = (await c.query("SELECT workspace_id FROM tandem_principal_workspaces($1) WHERE slug = $2", [session.principalId, slug])).rows[0];
      if (!ws) throw new HttpError(404, "not_found", "you are not a member of that workspace");
      const t = await issueWebSession(c, session.principalId, ws.workspace_id, null);
      await c.query("SELECT tandem_revoke_token($1)", [session.tokenId]);
      return t;
    },
    { workspaceId: session.workspaceId, principalId: session.principalId },
  );
  return { body: { slug }, session: { token } };
}

function slugify(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 50) || "workspace";
}

async function createWorkspace(session: Session, body: Body): Promise<Result> {
  const name = str(body, "name", 80);
  const base = slugify(name);
  for (let attempt = 0; attempt < 5; attempt++) {
    const slug = attempt === 0 ? base : `${base}-${Math.random().toString(36).slice(2, 6)}`;
    try {
      await tx((c) => c.query("SELECT tandem_create_workspace($1, $2, $3)", [slug, name, session.principalId]), {
        principalId: session.principalId,
      });
      return switchTo(session, slug);
    } catch (err) {
      if ((err as { code?: string }).code !== "23505") throw err;
    }
  }
  throw new HttpError(409, "exists", "could not find a free workspace address; try another name");
}

export async function POST(req: Request, { params }: { params: Promise<{ action: string }> }): Promise<Response> {
  const { action } = await params;
  return handler(async (r) => {
    assertSameOrigin(r);
    const session = await getSession(r);
    if (!session) throw new HttpError(401, "unauthenticated", "sign in first");
    const body = await readJson<Body>(r).catch(() => ({}) as Body);

    let result: Result;
    try {
      if (action === "workspace.switch") result = await switchTo(session, str(body, "slug", 63));
      else if (action === "workspace.create") result = await createWorkspace(session, body);
      else {
        const fn = actions[action];
        if (!fn) throw new HttpError(404, "not_found", "unknown action");
        result = await asSession(session, (c) => fn({ session, body, c }));
      }
    } catch (err) {
      if (err instanceof HttpError) throw err;
      sqlError(err);
    }

    const res = json(result.body);
    if (result.session) setSessionCookie(res, result.session.token);
    if (result.clear) clearSessionCookie(res);
    return res;
  })(req);
}
