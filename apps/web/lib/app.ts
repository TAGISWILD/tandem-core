// Server-side data for the signed-in app pages, read under RLS as the
// session's principal in its workspace. Changes go through /api/app/*.

import type { PoolClient } from "pg";
import { redirect } from "next/navigation";
import { tx } from "./db";
import { HttpError } from "./http";
import { rpConfig } from "./rp";
import { getPageSession, type Session } from "./session";

export type Role = "owner" | "admin" | "maintainer" | "agent" | "viewer";
const RANK: Record<Role, number> = { owner: 5, admin: 4, maintainer: 3, agent: 2, viewer: 1 };
export const atLeast = (role: string, min: Role) => (RANK[role as Role] ?? 0) >= RANK[min];

export const AGENT_SCOPES = ["git:read", "git:write", "mcp:lease", "events:read"];

/** For pages: the session, or a redirect to /login that comes back here. */
export async function requirePageSession(next: string): Promise<Session> {
  const session = await getPageSession();
  if (!session) redirect(`/login?next=${encodeURIComponent(next)}`);
  return session;
}

export function asSession<T>(session: Session, fn: (c: PoolClient) => Promise<T>): Promise<T> {
  return tx(fn, { workspaceId: session.workspaceId, principalId: session.principalId });
}

/** Git Smart HTTP lives on its own host (TANDEM_GIT_HOST), same scheme and port as the app. */
export function gitOrigin(): string {
  const url = new URL(rpConfig().origin);
  url.hostname = process.env.TANDEM_GIT_HOST || `git.${url.hostname}`;
  return url.origin;
}

export function cloneUrl(workspace: string, repo: string): string {
  return `${gitOrigin()}/git/${workspace}/${repo}.git`;
}

export function mcpUrl(): string {
  return `${rpConfig().origin}/mcp/`;
}

/** Postgres errors raised by the tandem_* functions, as API errors. */
export function sqlError(err: unknown): never {
  const e = err as { code?: string; message?: string };
  const map: Record<string, [number, string]> = {
    "42501": [403, "forbidden"],
    "22023": [400, "invalid"],
    "23505": [409, "exists"],
    TD004: [400, "invite_invalid"],
    TD007: [409, "last_sign_in"],
    TD008: [409, "last_owner"],
    P0002: [404, "not_found"],
  };
  const hit = e.code ? map[e.code] : undefined;
  if (hit) {
    const message = e.code === "23505" && !/already exists/.test(e.message ?? "") ? "that name is already taken" : (e.message ?? hit[1]);
    throw new HttpError(hit[0], hit[1], message);
  }
  throw err;
}

// ── Reads ────────────────────────────────────────────────────────────

export interface ShellData {
  workspace: { slug: string; name: string };
  workspaces: { slug: string; role: string }[];
  me: { id: string; name: string; githubLogin: string | null; avatarUrl: string | null; passkeys: number };
  role: string;
}

export async function shellData(session: Session): Promise<ShellData> {
  return asSession(session, async (c) => {
    const ws = (await c.query("SELECT slug::text, name FROM workspace")).rows[0];
    const all = (await c.query("SELECT slug, role::text FROM tandem_principal_workspaces($1)", [session.principalId])).rows;
    const me = (await c.query("SELECT * FROM tandem_my_account()")).rows[0];
    return {
      workspace: { slug: ws.slug, name: ws.name },
      workspaces: all,
      me: { id: me.principal_id, name: me.display_name, githubLogin: me.github_login, avatarUrl: me.avatar_url, passkeys: me.passkeys },
      role: session.role,
    };
  });
}

export interface Onboarding {
  hasRepo: boolean;
  hasCli: boolean;
  hasPush: boolean;
  hasAgent: boolean;
  hasTeam: boolean;
  dismissed: boolean;
  done: number;
  total: number;
}

export async function onboarding(session: Session): Promise<Onboarding> {
  const r = await asSession(session, async (c) => (await c.query("SELECT * FROM tandem_onboarding()")).rows[0]);
  const steps = [r.has_repo, r.has_cli, r.has_push, r.has_agent, r.has_team];
  return {
    hasRepo: r.has_repo,
    hasCli: r.has_cli,
    hasPush: r.has_push,
    hasAgent: r.has_agent,
    hasTeam: r.has_team,
    dismissed: r.dismissed,
    done: steps.filter(Boolean).length,
    total: steps.length,
  };
}

export interface RepoRow {
  id: string;
  name: string;
  createdAt: string;
  queued: number;
  merged: number;
  rejected: number;
  lastPushAt: string | null;
}

export async function repos(session: Session): Promise<RepoRow[]> {
  return asSession(session, async (c) => {
    const r = await c.query(`
      SELECT r.id::text, r.name, r.created_at,
             count(m.*) FILTER (WHERE m.status IN ('queued', 'running'))::int AS queued,
             count(m.*) FILTER (WHERE m.status = 'merged')::int AS merged,
             count(m.*) FILTER (WHERE m.status IN ('rejected_compliance', 'rejected_verify', 'conflict', 'failed'))::int AS rejected,
             (SELECT max(e.occurred_at) FROM event e WHERE e.stream = 'repo:' || r.id AND e.type = 'git.ref.updated') AS last_push_at
      FROM repo r LEFT JOIN merge_request m ON m.repo_id = r.id
      GROUP BY r.id ORDER BY r.created_at DESC`);
    return r.rows.map((x) => ({
      id: x.id,
      name: x.name,
      createdAt: x.created_at.toISOString(),
      queued: x.queued,
      merged: x.merged,
      rejected: x.rejected,
      lastPushAt: x.last_push_at?.toISOString() ?? null,
    }));
  });
}

export interface RepoDetail {
  id: string;
  name: string;
  createdAt: string;
  pushes: { ref: string; sha: string; by: string; at: string }[];
  merges: { id: number; ref: string; sha: string; status: string; by: string; at: string; reason: string | null }[];
}

export async function repoDetail(session: Session, name: string): Promise<RepoDetail | undefined> {
  return asSession(session, async (c) => {
    const repo = (await c.query("SELECT id::text, name, created_at FROM repo WHERE name = $1", [name])).rows[0];
    if (!repo) return undefined;
    const pushes = await c.query(
      `SELECT e.payload->>'ref' AS ref, e.payload->>'new_oid' AS sha, p.display_name AS by, e.occurred_at
       FROM event e LEFT JOIN principal p ON p.id = e.actor_id
       WHERE e.stream = 'repo:' || $1 AND e.type = 'git.ref.updated' ORDER BY e.seq DESC LIMIT 20`,
      [repo.id],
    );
    const merges = await c.query(
      `SELECT m.id, m.ref, m.sha, m.status::text, p.display_name AS by, m.created_at, m.result
       FROM merge_request m LEFT JOIN principal p ON p.id = m.principal_id
       WHERE m.repo_id = $1 ORDER BY m.id DESC LIMIT 20`,
      [repo.id],
    );
    return {
      id: repo.id,
      name: repo.name,
      createdAt: repo.created_at.toISOString(),
      pushes: pushes.rows.map((x) => ({ ref: x.ref, sha: x.sha ?? "", by: x.by ?? "someone", at: x.occurred_at.toISOString() })),
      merges: merges.rows.map((x) => ({
        id: Number(x.id),
        ref: x.ref,
        sha: x.sha,
        status: x.status,
        by: x.by ?? "someone",
        at: x.created_at.toISOString(),
        reason: mergeReason(x.status, x.result),
      })),
    };
  });
}

/** One line on why a merge request ended the way it did. */
function mergeReason(status: string, result: Record<string, unknown> | null): string | null {
  const r = result ?? {};
  switch (status) {
    case "rejected_compliance":
      return `${r.findings ?? "Some"} design-rule finding(s) block the merge`;
    case "rejected_verify":
      return r.timed_out ? "Checks timed out in the sandbox" : `Checks failed in the sandbox${r.exit_code != null ? ` (exit ${r.exit_code})` : ""}`;
    case "conflict": {
      const keys = Array.isArray(r.conflicts) ? r.conflicts.map((c: { entity_key?: string; path?: string }) => c.entity_key ?? c.path).filter(Boolean) : [];
      return keys.length ? `Conflicts with main in ${keys.slice(0, 3).join(", ")}` : "Conflicts with main";
    }
    case "failed":
      return typeof r.error === "string" ? r.error.slice(0, 160) : "The merge queue hit an error";
    case "merged":
      return r.noop ? "Already contained in main" : null;
    default:
      return null;
  }
}

export interface Member {
  id: string;
  name: string;
  kind: string;
  role: string;
  githubLogin: string | null;
  avatarUrl: string | null;
  joinedAt: string;
}
export interface Invite {
  id: string;
  role: string;
  createdBy: string | null;
  createdAt: string;
  expiresAt: string;
}

export async function members(session: Session): Promise<{ members: Member[]; invites: Invite[] }> {
  return asSession(session, async (c) => {
    const m = await c.query("SELECT * FROM tandem_members()");
    const invites = atLeast(session.role, "admin") ? (await c.query("SELECT * FROM tandem_invites()")).rows : [];
    return {
      members: m.rows
        .filter((x) => x.kind === "human")
        .map((x) => ({
          id: x.principal_id,
          name: x.display_name,
          kind: x.kind,
          role: x.role,
          githubLogin: x.github_login,
          avatarUrl: x.avatar_url,
          joinedAt: x.joined_at.toISOString(),
        })),
      invites: invites.map((x) => ({
        id: x.id,
        role: x.role,
        createdBy: x.created_by_name,
        createdAt: x.created_at.toISOString(),
        expiresAt: x.expires_at.toISOString(),
      })),
    };
  });
}

export interface Agent {
  id: string;
  name: string;
  ownerId: string | null;
  ownerName: string | null;
  joinedAt: string;
  activeTokens: number;
  lastUsedAt: string | null;
  tokens: { id: string; label: string | null; createdAt: string; lastUsedAt: string | null; createdBy: string | null }[];
}

export async function agents(session: Session): Promise<Agent[]> {
  return asSession(session, async (c) => {
    const list = (await c.query("SELECT * FROM tandem_agents()")).rows;
    const canSeeTokens = atLeast(session.role, "maintainer");
    const out: Agent[] = [];
    for (const a of list) {
      const tokens = canSeeTokens ? (await c.query("SELECT * FROM tandem_agent_tokens($1)", [a.principal_id])).rows : [];
      out.push({
        id: a.principal_id,
        name: a.display_name,
        ownerId: a.owner_id,
        ownerName: a.owner_name,
        joinedAt: a.joined_at.toISOString(),
        activeTokens: a.active_tokens,
        lastUsedAt: a.last_used_at?.toISOString() ?? null,
        tokens: tokens.map((t) => ({
          id: t.id,
          label: t.device_label,
          createdAt: t.created_at.toISOString(),
          lastUsedAt: t.last_used_at?.toISOString() ?? null,
          createdBy: t.created_by_name,
        })),
      });
    }
    return out;
  });
}

export interface AccountData {
  tokens: { id: string; kind: string; label: string | null; scopes: string[]; createdAt: string; lastUsedAt: string | null; expiresAt: string | null; current: boolean }[];
  passkeys: { id: string; nickname: string | null; createdAt: string; lastUsedAt: string | null; synced: boolean }[];
}

export async function account(session: Session): Promise<AccountData> {
  return asSession(session, async (c) => {
    const tokens = await c.query(
      `SELECT id::text, kind, device_label, scopes, created_at, last_used_at, expires_at FROM api_token
       WHERE principal_id = $1 AND kind IN ('cli_session', 'pat', 'web_session') AND revoked_at IS NULL
         AND (expires_at IS NULL OR expires_at > now())
       ORDER BY created_at DESC LIMIT 50`,
      [session.principalId],
    );
    const passkeys = await c.query(
      "SELECT id::text, nickname, created_at, last_used_at, backup_state FROM webauthn_credential ORDER BY created_at",
    );
    return {
      tokens: tokens.rows.map((t) => ({
        id: t.id,
        kind: t.kind,
        label: t.device_label,
        scopes: t.scopes,
        createdAt: t.created_at.toISOString(),
        lastUsedAt: t.last_used_at?.toISOString() ?? null,
        expiresAt: t.expires_at?.toISOString() ?? null,
        current: t.id === session.tokenId,
      })),
      passkeys: passkeys.rows.map((p) => ({
        id: p.id,
        nickname: p.nickname,
        createdAt: p.created_at.toISOString(),
        lastUsedAt: p.last_used_at?.toISOString() ?? null,
        synced: p.backup_state,
      })),
    };
  });
}

// ── Collaboration: board, plans, live progress, channel ──────────────

export interface BoardNode {
  id: string;
  parentId: string | null;
  kind: "phase" | "subphase" | "task";
  title: string;
  detail: string | null;
  status: "todo" | "doing" | "done" | "blocked";
  note: string | null;
  updatedBy: string | null;
  updatedAt: string;
  children: BoardNode[];
}
export interface PlanProposal {
  id: string;
  title: string;
  summary: string | null;
  tree: unknown[];
  by: string;
  via: string | null;
  at: string;
}
export interface LiveSession {
  key: string;
  principalId: string;
  who: string;
  kind: string;
  source: string;
  session: string;
  title: string | null;
  plan: { step: string; status: string }[];
  note: string | null;
  thinking: string | null;
  at: string;
}

export interface PlanRun {
  id: string;
  title: string;
  by: string;
  status: "waiting" | "running" | "finished" | "failed";
  runner: string | null;
  note: string | null;
  at: string;
}

export async function boardData(session: Session, repoId: string): Promise<{ board: BoardNode[]; plans: PlanProposal[]; live: LiveSession[]; runs: PlanRun[] }> {
  return asSession(session, async (c) => {
    const items = (
      await c.query(
        `SELECT b.id::text, b.parent_id::text, b.kind, b.title, b.detail, b.status, b.note, p.display_name AS by, b.updated_at
         FROM board_item b LEFT JOIN principal p ON p.id = coalesce(b.updated_by, b.created_by)
         WHERE b.repo_id = $1 ORDER BY b.position, b.created_at`,
        [repoId],
      )
    ).rows;
    const byId = new Map<string, BoardNode>(
      items.map((i) => [
        i.id,
        { id: i.id, parentId: i.parent_id, kind: i.kind, title: i.title, detail: i.detail, status: i.status, note: i.note, updatedBy: i.by, updatedAt: i.updated_at.toISOString(), children: [] },
      ]),
    );
    const board: BoardNode[] = [];
    for (const n of byId.values()) (n.parentId && byId.get(n.parentId) ? byId.get(n.parentId)!.children : board).push(n);
    const plans = (
      await c.query(
        `SELECT b.id::text, b.title, b.summary, b.tree, p.display_name AS by, b.via, b.created_at FROM board_plan b
         JOIN principal p ON p.id = b.proposed_by WHERE b.repo_id = $1 AND b.status = 'proposed' ORDER BY b.created_at DESC`,
        [repoId],
      )
    ).rows.map((r) => ({ id: r.id, title: r.title, summary: r.summary, tree: r.tree, by: r.by, via: r.via, at: r.created_at.toISOString() }));
    const live = (
      await c.query(
        `SELECT a.principal_id::text, p.display_name AS who, p.kind, a.source, a.session_key, a.title, a.plan, a.note, a.thinking, a.updated_at
         FROM agent_progress a JOIN principal p ON p.id = a.principal_id
         WHERE a.repo_id = $1 AND a.updated_at > now() - interval '3 days' ORDER BY a.updated_at DESC LIMIT 20`,
        [repoId],
      )
    ).rows.map((r) => ({
      key: `${r.principal_id}|${r.source}|${r.session_key}`,
      principalId: r.principal_id,
      who: r.who,
      kind: r.kind,
      source: r.source,
      session: r.session_key,
      title: r.title,
      plan: r.plan,
      note: r.note,
      thinking: r.thinking,
      at: r.updated_at.toISOString(),
    }));
    const runs = (
      await c.query(
        `SELECT b.id::text, b.title, p.display_name AS by, coalesce(b.run_status, 'waiting') AS status, b.run_runner, b.run_note,
                coalesce(b.run_finished_at, b.run_started_at, b.decided_at) AS at
         FROM board_plan b JOIN principal p ON p.id = b.proposed_by
         WHERE b.repo_id = $1 AND b.status = 'accepted' ORDER BY b.decided_at DESC LIMIT 5`,
        [repoId],
      )
    ).rows.map((r) => ({ id: r.id, title: r.title, by: r.by, status: r.status, runner: r.run_runner, note: r.run_note, at: r.at.toISOString() }));
    return { board, plans, live, runs };
  });
}

export interface ChatMessage {
  id: number;
  author: string;
  authorKind: string;
  avatarUrl: string | null;
  via: string | null;
  body: string;
  at: string;
  mine: boolean;
  mentionsMe: boolean;
}

export async function channelData(session: Session, repoId: string): Promise<ChatMessage[]> {
  return asSession(session, async (c) => {
    const r = await c.query(
      `SELECT * FROM (
         SELECT m.id, p.display_name AS author, p.kind, g.avatar_url, m.via, m.body, m.created_at,
                m.author_id = $2 AS mine, $2::uuid = ANY (m.mentions) AS mentions_me
         FROM channel_message m JOIN principal p ON p.id = m.author_id LEFT JOIN github_identity_public g ON g.principal_id = p.id
         WHERE m.repo_id = $1 ORDER BY m.id DESC LIMIT 200) x ORDER BY id`,
      [repoId, session.principalId],
    );
    return r.rows.map((m) => ({
      id: Number(m.id),
      author: m.author,
      authorKind: m.kind,
      avatarUrl: m.avatar_url,
      via: m.via,
      body: m.body,
      at: m.created_at.toISOString(),
      mine: m.mine,
      mentionsMe: m.mentions_me,
    }));
  });
}

// ── Mentions: who can be @mentioned, and your inbox ──────────────────

export interface Mentionable {
  handle: string;
  name: string;
  kind: "human" | "agent" | "group";
  avatarUrl: string | null;
}

export async function mentionables(session: Session): Promise<Mentionable[]> {
  return asSession(session, async (c) => {
    const rows = (await c.query("SELECT * FROM tandem_members()")).rows;
    const out: Mentionable[] = rows
      .filter((m) => m.principal_id !== session.principalId)
      .map((m) => ({
        handle: m.kind === "human" && m.github_login ? m.github_login : String(m.display_name).replace(/\s+/g, ""),
        name: m.display_name,
        kind: m.kind === "agent" ? "agent" : "human",
        avatarUrl: m.avatar_url,
      }));
    out.sort((a, b) => (a.kind === b.kind ? a.name.localeCompare(b.name) : a.kind === "agent" ? -1 : 1));
    return [...out, { handle: "agents", name: "Every agent", kind: "group", avatarUrl: null }, { handle: "all", name: "Everyone", kind: "group", avatarUrl: null }];
  });
}

export interface InboxItem {
  id: number;
  repo: string;
  author: string;
  authorKind: string;
  via: string | null;
  body: string;
  at: string;
  unread: boolean;
}

export async function inbox(session: Session): Promise<{ items: InboxItem[]; unread: number; latest: number }> {
  return asSession(session, async (c) => {
    const last = Number((await c.query("SELECT last_read_id FROM channel_read_state")).rows[0]?.last_read_id ?? 0);
    const r = await c.query(
      `SELECT m.id, r.name AS repo, p.display_name AS author, p.kind, m.via, m.body, m.created_at
       FROM channel_message m JOIN repo r ON r.id = m.repo_id JOIN principal p ON p.id = m.author_id
       WHERE $1::uuid = ANY (m.mentions) ORDER BY m.id DESC LIMIT 100`,
      [session.principalId],
    );
    const items = r.rows.map((m) => ({
      id: Number(m.id),
      repo: m.repo,
      author: m.author,
      authorKind: m.kind,
      via: m.via,
      body: m.body,
      at: m.created_at.toISOString(),
      unread: Number(m.id) > last,
    }));
    return { items, unread: items.filter((i) => i.unread).length, latest: items[0]?.id ?? 0 };
  });
}

export async function unreadMentions(session: Session): Promise<number> {
  return asSession(session, async (c) =>
    Number(
      (
        await c.query(
          `SELECT count(*) FROM channel_message WHERE $1::uuid = ANY (mentions)
           AND id > coalesce((SELECT last_read_id FROM channel_read_state), 0)`,
          [session.principalId],
        )
      ).rows[0].count,
    ),
  );
}
