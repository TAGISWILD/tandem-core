import { NextResponse } from "next/server";
import { tx } from "@/lib/db";
import { clearStateCookie, fetchGitHubUser, sameState, stateCookieName, type OAuthIntent } from "@/lib/github";
import { HttpError } from "@/lib/http";
import { rpConfig } from "@/lib/rp";
import { newSecret, sha256 } from "@/lib/secrets";
import { issueWebSession, resolveWorkspace, setSessionCookie } from "@/lib/session";

function readCookie(req: Request, name: string): string | undefined {
  for (const part of (req.headers.get("cookie") ?? "").split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === name) return decodeURIComponent(v.join("="));
  }
  return undefined;
}

/** Every failure lands on /login with a short code the page explains. */
function fail(code: string, next?: string): NextResponse {
  const url = new URL("/login", rpConfig().origin);
  url.searchParams.set("error", code);
  if (next) url.searchParams.set("next", next);
  const res = NextResponse.redirect(url, 303);
  clearStateCookie(res);
  return res;
}

const SQL_ERRORS: Record<string, string> = {
  TD004: "invite_invalid",
  TD006: "github_in_use",
  "23505": "github_in_use",
};

/**
 * GitHub's redirect back. Checks state against the cookie set at /start
 * (binding the round trip to this browser), redeems the server-side intent,
 * proves the GitHub identity, then issues what the intent asked for: a web
 * session, or a one-time CLI code sent to the CLI's loopback listener.
 */
export async function GET(req: Request): Promise<Response> {
  const params = new URL(req.url).searchParams;
  if (params.get("error")) return fail("github_cancelled");
  const state = params.get("state");
  const code = params.get("code");
  if (!code || !sameState(readCookie(req, stateCookieName()), state)) return fail("state_mismatch");

  let intent: OAuthIntent | undefined;
  try {
    const trip = await tx(async (c) => (await c.query("SELECT * FROM tandem_oauth_request_consume($1)", [sha256(state!)])).rows[0]);
    if (!trip) return fail("state_expired");
    intent = trip.intent as OAuthIntent;
    const user = await fetchGitHubUser(code, trip.code_verifier);
    const inviteHash = intent.inviteHash ? Buffer.from(intent.inviteHash, "hex") : null;

    const res = await tx(async (c) => {
      const who = (
        await c.query("SELECT * FROM tandem_github_signin($1, $2, $3, $4, $5, $6)", [
          user.id,
          user.login,
          user.name,
          user.avatarUrl,
          inviteHash,
          trip.link_principal,
        ])
      ).rows[0] as { principal_id: string; created: boolean; workspace_slug: string | null };
      const wanted = intent!.kind === "cli" ? (intent!.cli.workspace ?? who.workspace_slug ?? undefined) : (who.workspace_slug ?? undefined);
      const workspace = await resolveWorkspace(c, who.principal_id, wanted).catch(() => {
        throw new HttpError(403, "no_workspace", "you are not a member of that workspace");
      });

      if (intent!.kind === "web") {
        const token = await issueWebSession(c, who.principal_id, workspace.id, null);
        // A brand-new account starts with the getting-started tour.
        const out = NextResponse.redirect(new URL(who.created ? "/welcome" : intent!.next, rpConfig().origin), 303);
        setSessionCookie(out, token);
        return out;
      }

      const p = intent!.cli;
      const cliCode = newSecret("tdm_code");
      await c.query("SELECT tandem_cli_code_issue($1, $2, $3, $4, $5, $6, $7)", [
        cliCode.hash,
        p.codeChallenge,
        who.principal_id,
        workspace.id,
        null,
        p.scopes,
        p.deviceLabel,
      ]);
      // Fixed host: the port is the only caller-controlled part of the redirect.
      const loopback = new URL(`http://127.0.0.1:${p.port}/callback`);
      loopback.searchParams.set("code", cliCode.value);
      loopback.searchParams.set("state", p.state);
      return NextResponse.redirect(loopback, 303);
    });
    res.headers.set("cache-control", "no-store");
    clearStateCookie(res);
    return res;
  } catch (err) {
    const next = intent?.kind === "web" ? intent.next : undefined;
    if (err instanceof HttpError) return fail(err.code, next);
    const sqlCode = (err as { code?: string }).code;
    if (sqlCode && SQL_ERRORS[sqlCode]) return fail(SQL_ERRORS[sqlCode], next);
    console.error("github sign-in failed", err);
    return fail("internal_error", next);
  }
}
