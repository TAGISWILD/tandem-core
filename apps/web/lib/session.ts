import type { NextResponse } from "next/server";
import type { PoolClient } from "pg";
import { tx } from "./db";
import { newSecret, sha256 } from "./secrets";
import { rpConfig } from "./rp";

const WEB_SESSION_TTL_HOURS = 12;
// Everything the role allows; tandem_issue_token caps it to the holder's role.
const ALL_SCOPES = ["git:read", "git:write", "mcp:lease", "events:read", "tokens:delegate", "workspace:admin"];

export interface Session {
  tokenId: string;
  principalId: string;
  workspaceId: string;
  role: string;
  scopes: string[];
}

function cookieName(): string {
  // __Host- requires Secure, so it only applies on https origins.
  return rpConfig().secureCookies ? "__Host-tdm_session" : "tdm_session";
}

function readCookie(req: Request, name: string): string | undefined {
  const header = req.headers.get("cookie") ?? "";
  for (const part of header.split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === name) return decodeURIComponent(v.join("="));
  }
  return undefined;
}

export async function getSession(req: Request): Promise<Session | undefined> {
  return sessionForToken(readCookie(req, cookieName()));
}

/** For server components and pages, which have no Request object. */
export async function getPageSession(): Promise<Session | undefined> {
  const { cookies } = await import("next/headers");
  return sessionForToken((await cookies()).get(cookieName())?.value);
}

async function sessionForToken(token: string | undefined): Promise<Session | undefined> {
  if (!token) return undefined;
  const rows = await tx(async (c) => {
    const r = await c.query("SELECT * FROM tandem_authenticate($1)", [sha256(token)]);
    return r.rows;
  });
  const row = rows[0];
  if (!row || row.kind !== "web_session") return undefined;
  return {
    tokenId: row.token_id,
    principalId: row.principal_id,
    workspaceId: row.workspace_id,
    role: row.role,
    scopes: row.scopes,
  };
}

/** Mints a web session inside the caller's transaction. */
export async function issueWebSession(
  c: PoolClient,
  principalId: string,
  workspaceId: string,
  credentialId: string | null,
): Promise<string> {
  const secret = newSecret("tdm_web");
  await c.query(
    `SELECT * FROM tandem_issue_token($1, $2, 'web_session', $3, $4, $2, make_interval(hours => $5), NULL, $6, NULL)`,
    [workspaceId, principalId, secret.hash, ALL_SCOPES, WEB_SESSION_TTL_HOURS, credentialId],
  );
  return secret.value;
}

export function setSessionCookie(res: NextResponse, token: string): void {
  res.cookies.set({
    name: cookieName(),
    value: token,
    httpOnly: true,
    secure: rpConfig().secureCookies,
    sameSite: "lax",
    path: "/",
    maxAge: WEB_SESSION_TTL_HOURS * 3600,
  });
}

/** Picks the requested workspace by slug, or the principal's oldest membership. */
export async function resolveWorkspace(
  c: PoolClient,
  principalId: string,
  slug?: string,
): Promise<{ id: string; slug: string }> {
  const r = await c.query("SELECT * FROM tandem_principal_workspaces($1)", [principalId]);
  const match = slug ? r.rows.find((w) => w.slug === slug) : r.rows[0];
  if (!match) throw Object.assign(new Error("no workspace"), { noWorkspace: true });
  return { id: match.workspace_id, slug: match.slug };
}

export function clearSessionCookie(res: NextResponse): void {
  res.cookies.set({ name: cookieName(), value: "", httpOnly: true, secure: rpConfig().secureCookies, sameSite: "lax", path: "/", maxAge: 0 });
}
