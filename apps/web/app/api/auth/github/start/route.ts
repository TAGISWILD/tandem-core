import { NextResponse } from "next/server";
import { parseCliParams } from "@/lib/cli-params";
import { tx } from "@/lib/db";
import { newRoundTrip, setStateCookie, type OAuthIntent } from "@/lib/github";
import { HttpError, assertSameOrigin, handler, safeNext } from "@/lib/http";
import { sha256 } from "@/lib/secrets";
import { getSession } from "@/lib/session";

/**
 * "Continue with GitHub": a plain <form method="post"> from our own pages, so
 * the Origin check holds and a bare link can't start a sign-in (or a CLI
 * grant) on someone's behalf. What the round trip is for is stored
 * server-side; the browser only carries the state cookie.
 *
 * Fields: intent=web|cli, next, invite, link=1 (attach GitHub to the signed-in
 * account), and for intent=cli the /cli/auth parameters.
 */
export const POST = handler(async (req) => {
  assertSameOrigin(req);
  const form = await req.formData().catch(() => {
    throw new HttpError(400, "invalid_form", "expected a form submission");
  });
  const field = (k: string) => {
    const v = form.get(k);
    return typeof v === "string" && v !== "" ? v : undefined;
  };
  const invite = field("invite")?.trim();
  const inviteHash = invite ? sha256(invite).toString("hex") : undefined;

  let intent: OAuthIntent;
  if (field("intent") === "cli") {
    const parsed = parseCliParams({
      port: field("port"),
      state: field("state"),
      code_challenge: field("code_challenge"),
      scopes: field("scopes"),
      workspace: field("workspace"),
      device_label: field("device_label"),
    });
    if (!parsed.ok) throw new HttpError(400, "invalid_request", parsed.error);
    intent = { kind: "cli", cli: parsed.value, inviteHash };
  } else {
    intent = { kind: "web", next: safeNext(field("next")), inviteHash };
  }

  const link = field("link") === "1" ? (await getSession(req))?.principalId : undefined;
  const trip = newRoundTrip();
  await tx((c) =>
    c.query("SELECT tandem_oauth_request_create($1, $2, $3, $4)", [sha256(trip.state), trip.verifier, intent, link ?? null]),
  );

  const res = NextResponse.redirect(trip.authorizeUrl, 303);
  res.headers.set("cache-control", "no-store");
  setStateCookie(res, trip.state);
  return res;
});
