import { randomBytes } from "node:crypto";
import { generateRegistrationOptions } from "@simplewebauthn/server";
import { tx } from "@/lib/db";
import { HttpError, assertSameOrigin, handler, json, readJson } from "@/lib/http";
import { rpConfig } from "@/lib/rp";
import { b64url, fromB64url } from "@/lib/secrets";
import { getSession } from "@/lib/session";

interface Body {
  invite_code?: string;
  display_name?: string;
}

/**
 * Two ways in (PLAN.md §5.1):
 *   - signed in: add another passkey to your own principal
 *   - invite code: first passkey for a new human; the invite is checked and
 *     redeemed at /verify, so abandoning here costs nothing
 */
export const POST = handler(async (req) => {
  assertSameOrigin(req);
  const body = await readJson<Body>(req);
  const session = await getSession(req);
  const { id: rpID, name: rpName } = rpConfig(req);

  const options = await tx(
    async (c) => {
      let userID: Uint8Array;
      let userName: string;
      let exclude: { id: string; transports?: string[] }[] = [];

      if (session) {
        const p = (await c.query("SELECT display_name FROM principal WHERE id = $1", [session.principalId])).rows[0];
        userID = Buffer.from(session.principalId.replaceAll("-", ""), "hex");
        userName = p?.display_name ?? "Tandem user";
        exclude = (await c.query("SELECT * FROM tandem_webauthn_list($1)", [session.principalId])).rows.map((r) => ({
          id: b64url(r.credential_id),
          transports: r.transports,
        }));
      } else {
        const name = body.display_name?.trim() ?? "";
        if (!body.invite_code || name.length < 1 || name.length > 80) {
          throw new HttpError(400, "invite_required", "an invite code and a display name (1-80 chars) are required");
        }
        userID = randomBytes(16);
        userName = name;
      }

      const opts = await generateRegistrationOptions({
        rpName,
        rpID,
        userName,
        userDisplayName: userName,
        userID: new Uint8Array(userID),
        attestationType: "none",
        excludeCredentials: exclude,
        authenticatorSelection: { residentKey: "required", userVerification: "required" },
      });
      await c.query("SELECT tandem_challenge_create($1, 'register', $2)", [
        fromB64url(opts.challenge),
        session?.principalId ?? null,
      ]);
      return opts;
    },
    session ? { workspaceId: session.workspaceId, principalId: session.principalId } : {},
  );

  return json(options);
});
