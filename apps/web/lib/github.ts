// "Continue with GitHub" (OAuth web flow with PKCE). GitHub only proves who
// the person is: we read their public profile once and drop the access token.
// Tandem's own sessions, CLI codes and workspaces are issued afterwards, the
// same way as after a passkey assertion.

import { randomBytes, timingSafeEqual } from "node:crypto";
import type { NextResponse } from "next/server";
import type { CliParams } from "./cli-params";
import { HttpError } from "./http";
import { rpConfig } from "./rp";
import { b64url, pkceChallenge } from "./secrets";

// Overridable for GitHub Enterprise Server (and the local e2e's stand-in).
const WEB_BASE = () => (process.env.GITHUB_OAUTH_WEB_URL || "https://github.com").replace(/\/$/, "");
const API_BASE = () => (process.env.GITHUB_OAUTH_API_URL || "https://api.github.com").replace(/\/$/, "");
const STATE_TTL_S = 600;

/** What the round trip is for, stored server-side under the state's hash. */
export type OAuthIntent =
  | { kind: "web"; next: string; inviteHash?: string }
  | { kind: "cli"; cli: CliParams; inviteHash?: string };

export interface GitHubUser {
  id: number;
  login: string;
  name: string | null;
  avatarUrl: string | null;
}

function config(): { clientId: string; clientSecret: string } {
  const clientId = process.env.GITHUB_OAUTH_CLIENT_ID;
  const clientSecret = process.env.GITHUB_OAUTH_CLIENT_SECRET;
  if (!clientId || !clientSecret) {
    throw new HttpError(503, "github_not_configured", "GitHub sign-in is not configured on this server");
  }
  return { clientId, clientSecret };
}

export function githubEnabled(): boolean {
  return Boolean(process.env.GITHUB_OAUTH_CLIENT_ID && process.env.GITHUB_OAUTH_CLIENT_SECRET);
}

/** The callback lives on the configured origin only, never one derived from the request. */
export function callbackUrl(): string {
  return `${rpConfig().origin}/api/auth/github/callback`;
}

export function stateCookieName(): string {
  return rpConfig().secureCookies ? "__Host-tdm_gh_state" : "tdm_gh_state";
}

export function newRoundTrip(): { state: string; verifier: string; authorizeUrl: string } {
  const { clientId } = config();
  const state = b64url(randomBytes(32));
  const verifier = b64url(randomBytes(32));
  const url = new URL(`${WEB_BASE()}/login/oauth/authorize`);
  url.searchParams.set("client_id", clientId);
  url.searchParams.set("redirect_uri", callbackUrl());
  url.searchParams.set("state", state);
  url.searchParams.set("code_challenge", pkceChallenge(verifier));
  url.searchParams.set("code_challenge_method", "S256");
  url.searchParams.set("allow_signup", "true");
  // No scope: the public profile is all we need.
  return { state, verifier, authorizeUrl: url.toString() };
}

export function setStateCookie(res: NextResponse, state: string): void {
  res.cookies.set({
    name: stateCookieName(),
    value: state,
    httpOnly: true,
    secure: rpConfig().secureCookies,
    // Lax, so the cookie comes back on GitHub's top-level redirect to us.
    sameSite: "lax",
    path: "/",
    maxAge: STATE_TTL_S,
  });
}

export function clearStateCookie(res: NextResponse): void {
  res.cookies.set({ name: stateCookieName(), value: "", httpOnly: true, secure: rpConfig().secureCookies, sameSite: "lax", path: "/", maxAge: 0 });
}

export function sameState(a: string | undefined, b: string | null): boolean {
  if (!a || !b) return false;
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

/** Code -> GitHub access token -> profile. The token is used for one request and discarded. */
export async function fetchGitHubUser(code: string, verifier: string): Promise<GitHubUser> {
  const { clientId, clientSecret } = config();
  const tokenRes = await fetch(`${WEB_BASE()}/login/oauth/access_token`, {
    method: "POST",
    headers: { accept: "application/json", "content-type": "application/json" },
    body: JSON.stringify({
      client_id: clientId,
      client_secret: clientSecret,
      code,
      redirect_uri: callbackUrl(),
      code_verifier: verifier,
    }),
    signal: AbortSignal.timeout(10_000),
  });
  const grant = (await tokenRes.json().catch(() => ({}))) as { access_token?: string; error?: string };
  if (!tokenRes.ok || !grant.access_token) {
    throw new HttpError(400, "github_denied", `GitHub did not accept the sign-in (${grant.error ?? tokenRes.status})`);
  }

  const userRes = await fetch(`${API_BASE()}/user`, {
    headers: {
      accept: "application/vnd.github+json",
      authorization: `Bearer ${grant.access_token}`,
      "user-agent": "tandem",
      "x-github-api-version": "2022-11-28",
    },
    signal: AbortSignal.timeout(10_000),
  });
  const u = (await userRes.json().catch(() => ({}))) as { id?: unknown; login?: unknown; name?: unknown; avatar_url?: unknown };
  if (!userRes.ok || typeof u.id !== "number" || typeof u.login !== "string") {
    throw new HttpError(502, "github_unavailable", "could not read your GitHub profile");
  }
  return {
    id: u.id,
    login: u.login,
    name: typeof u.name === "string" ? u.name.slice(0, 80) : null,
    avatarUrl: typeof u.avatar_url === "string" ? u.avatar_url : null,
  };
}
