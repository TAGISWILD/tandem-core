import { verifyRegistrationResponse, type RegistrationResponseJSON } from "@simplewebauthn/server";
import { tx } from "@/lib/db";
import { HttpError, assertSameOrigin, handler, json, readJson } from "@/lib/http";
import { rpConfig } from "@/lib/rp";
import { b64url, fromB64url, sha256 } from "@/lib/secrets";
import { getSession, issueWebSession, resolveWorkspace, setSessionCookie } from "@/lib/session";
import { consumeChallenge, signedChallenge } from "@/lib/webauthn";

interface Body {
  response: RegistrationResponseJSON;
  invite_code?: string;
  display_name?: string;
  nickname?: string;
}

export const POST = handler(async (req) => {
  assertSameOrigin(req);
  const body = await readJson<Body>(req);
  if (!body.response?.response?.clientDataJSON) throw new HttpError(400, "invalid_response", "missing response");

  const challenge = signedChallenge(body.response);
  const { principalId: boundPrincipal } = await consumeChallenge(challenge, "register");
  const session = await getSession(req);
  if (boundPrincipal && boundPrincipal !== session?.principalId) {
    throw new HttpError(403, "session_mismatch", "this registration belongs to a different session");
  }

  const { id: rpID, origin } = rpConfig(req);
  let verification;
  try {
    verification = await verifyRegistrationResponse({
      response: body.response,
      expectedChallenge: b64url(challenge),
      expectedOrigin: origin,
      expectedRPID: rpID,
      requireUserVerification: true,
    });
  } catch (err) {
    throw new HttpError(400, "attestation_invalid", (err as Error).message);
  }
  if (!verification.verified) throw new HttpError(400, "attestation_invalid", "registration could not be verified");
  const info = verification.registrationInfo;

  const result = await tx(async (c) => {
    let principalId: string;
    let workspace: { id: string; slug: string };

    if (boundPrincipal && session) {
      principalId = session.principalId;
      workspace = await resolveWorkspace(c, principalId);
    } else {
      if (!body.invite_code || !body.display_name) {
        throw new HttpError(400, "invite_required", "invite code and display name are required");
      }
      try {
        const r = await c.query("SELECT * FROM tandem_invite_redeem($1, $2)", [
          sha256(body.invite_code),
          body.display_name.trim().slice(0, 80),
        ]);
        principalId = r.rows[0].principal_id;
      } catch (err) {
        if ((err as { code?: string }).code === "TD004") {
          throw new HttpError(400, "invite_invalid", "invite is invalid, expired or already used");
        }
        throw err;
      }
      workspace = await resolveWorkspace(c, principalId);
    }

    const credentialId = (
      await c.query("SELECT tandem_webauthn_add($1, $2, $3, $4, $5, $6, $7, $8, $9) AS id", [
        principalId,
        fromB64url(info.credential.id),
        Buffer.from(info.credential.publicKey),
        info.credential.counter,
        body.response.response.transports ?? [],
        info.aaguid,
        info.credentialDeviceType === "multiDevice",
        info.credentialBackedUp,
        body.nickname?.slice(0, 80) ?? null,
      ])
    ).rows[0].id as string;

    const token = await issueWebSession(c, principalId, workspace.id, credentialId);
    return { principalId, workspace, token };
  });

  const res = json({ principal_id: result.principalId, workspace: result.workspace });
  setSessionCookie(res, result.token);
  return res;
});
