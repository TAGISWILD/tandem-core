import {
  generateAuthenticationOptions,
  verifyAuthenticationResponse,
  type AuthenticationResponseJSON,
  type RegistrationResponseJSON,
} from "@simplewebauthn/server";
import type { PoolClient } from "pg";
import { tx } from "./db";
import { HttpError } from "./http";
import { rpConfig } from "./rp";
import { b64url, fromB64url } from "./secrets";

/**
 * Challenges are looked up by the value the authenticator signed, read from
 * clientDataJSON. The library then re-checks it against what we stored, and
 * consuming deletes it, so each challenge works once.
 */
export function signedChallenge(response: AuthenticationResponseJSON | RegistrationResponseJSON): Buffer {
  try {
    const clientData = JSON.parse(fromB64url(response.response.clientDataJSON).toString("utf8"));
    return fromB64url(clientData.challenge);
  } catch {
    throw new HttpError(400, "invalid_response", "malformed clientDataJSON");
  }
}

/**
 * Consumes in its own committed transaction: if verification later fails and
 * the caller's transaction rolls back, the challenge must stay used.
 */
export async function consumeChallenge(
  challenge: Buffer,
  purpose: "register" | "login",
): Promise<{ principalId: string | null }> {
  const row = await tx(async (c) => {
    const r = await c.query("SELECT * FROM tandem_challenge_consume($1, $2)", [challenge, purpose]);
    return r.rows[0];
  });
  if (!row?.found) throw new HttpError(400, "challenge_invalid", "challenge expired or already used");
  return { principalId: row.principal_id };
}

/** Discoverable-credential login options: no allowCredentials, UV required. */
export async function loginOptions(c: PoolClient, req?: Request) {
  const options = await generateAuthenticationOptions({
    rpID: rpConfig(req).id,
    userVerification: "required",
  });
  await c.query("SELECT tandem_challenge_create($1, 'login', NULL)", [fromB64url(options.challenge)]);
  return options;
}

/**
 * Verifies a passkey assertion and records the new signature counter.
 * Returns the principal and the internal credential row id.
 */
export async function verifyAssertion(
  c: PoolClient,
  response: AuthenticationResponseJSON,
  req?: Request,
): Promise<{ principalId: string; credentialId: string }> {
  const challenge = signedChallenge(response);
  await consumeChallenge(challenge, "login");

  const cred = (await c.query("SELECT * FROM tandem_webauthn_get($1)", [fromB64url(response.rawId)])).rows[0];
  if (!cred) throw new HttpError(401, "unknown_credential", "passkey not recognised");

  const { id, origin } = rpConfig(req);
  let verification;
  try {
    verification = await verifyAuthenticationResponse({
      response,
      expectedChallenge: b64url(challenge),
      expectedOrigin: origin,
      expectedRPID: id,
      requireUserVerification: true,
      credential: {
        id: response.rawId,
        publicKey: new Uint8Array(cred.public_key),
        counter: Number(cred.sign_count),
        transports: cred.transports,
      },
    });
  } catch (err) {
    const message = (err as Error).message;
    // The library applies the same counter rule as tandem_webauthn_record_use
    // (which remains as defense in depth), so it usually fires first.
    if (/counter value \d+ was lower than expected/i.test(message)) {
      throw new HttpError(401, "counter_regressed", "passkey counter regressed; possible cloned authenticator");
    }
    throw new HttpError(401, "assertion_invalid", message);
  }
  if (!verification.verified) throw new HttpError(401, "assertion_invalid", "passkey assertion failed");

  const { newCounter, credentialBackedUp } = verification.authenticationInfo;
  try {
    await c.query("SELECT tandem_webauthn_record_use($1, $2, $3)", [cred.id, newCounter, credentialBackedUp]);
  } catch (err) {
    if ((err as { code?: string }).code === "TD002") {
      throw new HttpError(401, "counter_regressed", "passkey counter regressed; possible cloned authenticator");
    }
    throw err;
  }
  return { principalId: cred.principal_id, credentialId: cred.id };
}
