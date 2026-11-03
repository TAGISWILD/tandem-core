// Per-principal bearer tokens, verified against api_token (PLAN.md §5.1).
// tandem_authenticate() checks revocation, absolute and idle expiry, and the
// live membership role, and returns scopes capped to that role.

import { createHash } from "node:crypto";
import type { IncomingMessage } from "node:http";
import pg from "pg";
import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";

export interface TandemIdentity {
  tokenId: string;
  principalId: string;
  workspaceId: string;
  kind: string;
  role: string;
}

let pool: pg.Pool | undefined;

export function getPool(): pg.Pool {
  if (!pool) {
    const connectionString = process.env.DATABASE_URL;
    if (!connectionString) throw new Error("DATABASE_URL is not set");
    pool = new pg.Pool({ connectionString, max: 10 });
  }
  return pool;
}

function bearer(req: IncomingMessage): string | undefined {
  const header = req.headers.authorization ?? "";
  return header.startsWith("Bearer ") ? header.slice("Bearer ".length).trim() || undefined : undefined;
}

/**
 * Resolves the request's bearer token. Returns undefined for a missing,
 * unknown, expired or revoked token, and for browser web_session tokens,
 * which never leave the browser. Throws if the database is unreachable,
 * so callers fail closed.
 */
export async function authenticate(req: IncomingMessage): Promise<AuthInfo | undefined> {
  const token = bearer(req);
  if (!token) return undefined;
  const hash = createHash("sha256").update(token).digest();
  const { rows } = await getPool().query(
    `SELECT token_id::text, principal_id::text, workspace_id::text, kind, role::text, scopes
     FROM tandem_authenticate($1)`,
    [hash],
  );
  const row = rows[0];
  if (!row || row.kind === "web_session") return undefined;

  const identity: TandemIdentity = {
    tokenId: row.token_id,
    principalId: row.principal_id,
    workspaceId: row.workspace_id,
    kind: row.kind,
    role: row.role,
  };
  return { token, clientId: row.principal_id, scopes: row.scopes, extra: { tandem: identity } };
}

export function identityOf(auth: AuthInfo | undefined): TandemIdentity | undefined {
  return auth?.extra?.tandem as TandemIdentity | undefined;
}
