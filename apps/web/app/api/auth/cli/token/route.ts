import { tx } from "@/lib/db";
import { HttpError, handler, json, readJson } from "@/lib/http";
import { newSecret, pkceChallenge, sha256 } from "@/lib/secrets";

interface Body {
  code?: unknown;
  code_verifier?: unknown;
}

const VERIFIER = /^[A-Za-z0-9\-._~]{43,128}$/; // RFC 7636 §4.1
const CLI_SESSION = { ttlDays: 90, idleDays: 30 };

/**
 * Step 4 of the CLI login: code + PKCE verifier -> long-lived CLI session.
 * Called by the CLI, not a browser, so there is no Origin check. The token is
 * returned in the body only.
 */
export const POST = handler(async (req) => {
  const body = await readJson<Body>(req);
  if (typeof body.code !== "string" || typeof body.code_verifier !== "string" || !VERIFIER.test(body.code_verifier)) {
    throw new HttpError(400, "invalid_request", "code and a valid code_verifier are required");
  }

  // Redeem in its own transaction so a wrong verifier still burns the code.
  const grant = await tx(async (c) => {
    const r = await c.query("SELECT * FROM tandem_cli_code_redeem($1, $2)", [
      sha256(body.code as string),
      pkceChallenge(body.code_verifier as string),
    ]);
    return r.rows[0];
  });
  if (!grant?.challenge_ok) throw new HttpError(400, "invalid_grant", "code is invalid, expired, used, or the verifier does not match");

  const secret = newSecret("tdm_cli");
  const issued = await tx(async (c) => {
    const r = await c.query(
      `SELECT t.*, w.slug FROM tandem_issue_token($1, $2, 'cli_session', $3, $4, $2,
         make_interval(days => $5), make_interval(days => $6), $7, $8) t
       CROSS JOIN LATERAL (SELECT slug FROM tandem_principal_workspaces($2) WHERE workspace_id = $1) w`,
      [grant.workspace_id, grant.principal_id, secret.hash, grant.scopes, CLI_SESSION.ttlDays,
       CLI_SESSION.idleDays, grant.credential_id, grant.device_label],
    );
    return r.rows[0];
  });

  return json({
    token_type: "bearer",
    access_token: secret.value,
    token_id: issued.token_id,
    scopes: issued.scopes,
    expires_at: issued.expires_at,
    idle_timeout_days: CLI_SESSION.idleDays,
    principal_id: grant.principal_id,
    workspace: { id: grant.workspace_id, slug: issued.slug },
  });
});
