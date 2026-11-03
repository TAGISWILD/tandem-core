import type { AuthenticationResponseJSON } from "@simplewebauthn/server";
import { tx } from "@/lib/db";
import { HttpError, assertSameOrigin, handler, json, readJson } from "@/lib/http";
import { issueWebSession, resolveWorkspace, setSessionCookie } from "@/lib/session";
import { verifyAssertion } from "@/lib/webauthn";

interface Body {
  response: AuthenticationResponseJSON;
  workspace?: string;
}

export const POST = handler(async (req) => {
  assertSameOrigin(req);
  const body = await readJson<Body>(req);
  if (!body.response?.rawId) throw new HttpError(400, "invalid_response", "missing response");

  const result = await tx(async (c) => {
    const { principalId, credentialId } = await verifyAssertion(c, body.response, req);
    const workspace = await resolveWorkspace(c, principalId, body.workspace).catch(() => {
      throw new HttpError(403, "no_workspace", "you are not a member of that workspace");
    });
    const token = await issueWebSession(c, principalId, workspace.id, credentialId);
    return { principalId, workspace, token };
  });

  const res = json({ principal_id: result.principalId, workspace: result.workspace });
  setSessionCookie(res, result.token);
  return res;
});
