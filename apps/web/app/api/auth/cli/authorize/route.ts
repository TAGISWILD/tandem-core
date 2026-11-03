import type { AuthenticationResponseJSON } from "@simplewebauthn/server";
import { tx } from "@/lib/db";
import { HttpError, assertSameOrigin, handler, json, readJson } from "@/lib/http";
import { newSecret } from "@/lib/secrets";
import { resolveWorkspace } from "@/lib/session";
import { verifyAssertion } from "@/lib/webauthn";
import { parseCliParams } from "@/lib/cli-params";

interface Body {
  response: AuthenticationResponseJSON;
  port: unknown;
  state: unknown;
  code_challenge: unknown;
  scopes?: unknown;
  workspace?: unknown;
  device_label?: unknown;
}

/**
 * Step 3 of the CLI login (PLAN.md §5.1): a fresh passkey assertion yields a
 * one-time code. The browser redirects to the CLI's loopback listener with the
 * code, never a token. The CLI then redeems it at /api/auth/cli/token with its
 * PKCE verifier. A new assertion is required every time, so a link alone
 * can't mint a CLI session.
 */
export const POST = handler(async (req) => {
  assertSameOrigin(req);
  const body = await readJson<Body>(req);
  const params = parseCliParams({ ...body });
  if (!params.ok) throw new HttpError(400, "invalid_request", params.error);
  if (!body.response?.rawId) throw new HttpError(400, "invalid_response", "missing response");
  const p = params.value;

  const code = newSecret("tdm_code");
  const workspace = await tx(async (c) => {
    const { principalId, credentialId } = await verifyAssertion(c, body.response, req);
    const ws = await resolveWorkspace(c, principalId, p.workspace).catch(() => {
      throw new HttpError(403, "no_workspace", "you are not a member of that workspace");
    });
    await c.query("SELECT tandem_cli_code_issue($1, $2, $3, $4, $5, $6, $7)", [
      code.hash,
      p.codeChallenge,
      principalId,
      ws.id,
      credentialId,
      p.scopes,
      p.deviceLabel,
    ]);
    return ws;
  });

  // Fixed host: the port is the only caller-controlled part of the redirect.
  const redirect = new URL(`http://127.0.0.1:${p.port}/callback`);
  redirect.searchParams.set("code", code.value);
  redirect.searchParams.set("state", p.state);
  return json({ redirect: redirect.toString(), workspace });
});
