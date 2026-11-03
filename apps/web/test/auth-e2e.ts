// End-to-end auth test against a running stack, through the Nginx edge:
// invite -> passkey registration -> login -> CLI PKCE login, plus the replay,
// origin, PKCE and cloned-authenticator failure paths.
//
//   TANDEM_E2E_ORIGIN=http://localhost:8797 TANDEM_E2E_INVITE=<code> node test/auth-e2e.ts

import { createHash, randomBytes } from "node:crypto";
import { SoftAuthenticator } from "./soft-authenticator.ts";

const ORIGIN = process.env.TANDEM_E2E_ORIGIN ?? "http://localhost:8797";
const INVITE = process.env.TANDEM_E2E_INVITE ?? "";
const RP_ID = new URL(ORIGIN).hostname;

let failures = 0;
function check(cond: boolean, what: string, detail?: unknown) {
  if (cond) console.log(`  ok   ${what}`);
  else {
    failures++;
    console.log(`  FAIL ${what}`, detail ?? "");
  }
}

let cookie = "";
async function post(path: string, body: unknown, opts: { origin?: string | null; withCookie?: boolean } = {}) {
  const headers: Record<string, string> = { "content-type": "application/json" };
  const origin = opts.origin === undefined ? ORIGIN : opts.origin;
  if (origin) headers.origin = origin;
  if (opts.withCookie && cookie) headers.cookie = cookie;
  const res = await fetch(ORIGIN + path, { method: "POST", headers, body: JSON.stringify(body) });
  const setCookie = res.headers.get("set-cookie");
  if (setCookie) cookie = setCookie.split(";")[0];
  return { status: res.status, body: await res.json().catch(() => ({})), headers: res.headers };
}

const pkce = () => {
  const verifier = randomBytes(32).toString("base64url");
  return { verifier, challenge: createHash("sha256").update(verifier).digest("base64url") };
};

async function cliAuthorize(auth: SoftAuthenticator, challenge: string, counter?: number) {
  const opts = await post("/api/auth/webauthn/login/options", {});
  const state = randomBytes(16).toString("base64url");
  const r = await post("/api/auth/cli/authorize", {
    response: auth.assert(opts.body, counter),
    port: 49152,
    state,
    code_challenge: challenge,
    scopes: ["git:read", "git:write", "mcp:lease"],
    device_label: "e2e-laptop",
  });
  return { ...r, state };
}

async function main() {
  if (!INVITE) throw new Error("TANDEM_E2E_INVITE is required");
  console.log(`auth e2e against ${ORIGIN} (rpID ${RP_ID})`);
  const alice = new SoftAuthenticator(RP_ID, ORIGIN);

  // Registration via invite.
  const regBody = { invite_code: INVITE, display_name: "Alice" };
  check((await post("/api/auth/webauthn/register/options", regBody, { origin: "https://evil.example" })).status === 403,
    "cross-origin POST rejected");
  const regOpts = await post("/api/auth/webauthn/register/options", regBody);
  check(regOpts.status === 200 && regOpts.body.rp?.id === RP_ID, "register/options returns RP", regOpts.body);
  check(regOpts.body.authenticatorSelection?.userVerification === "required" &&
        regOpts.body.authenticatorSelection?.residentKey === "required", "UV and discoverable credential required");
  const reg = await post("/api/auth/webauthn/register/verify", { ...regBody, response: alice.register(regOpts.body) });
  check(reg.status === 200 && reg.body.workspace?.slug, "passkey registered via invite", reg.body);
  check(/HttpOnly/i.test(reg.headers.get("set-cookie") ?? "") && /SameSite=lax/i.test(reg.headers.get("set-cookie") ?? ""),
    "session cookie is HttpOnly + SameSite=Lax");

  const reuse = await post("/api/auth/webauthn/register/options", regBody);
  const mallory = new SoftAuthenticator(RP_ID, ORIGIN);
  const reuseVerify = await post("/api/auth/webauthn/register/verify", { invite_code: INVITE, display_name: "Mallory", response: mallory.register(reuse.body) });
  check(reuseVerify.status === 400 && reuseVerify.body.error === "invite_invalid", "invite cannot be reused", reuseVerify.body);

  // Signed-in: add a second passkey; the first is excluded.
  const second = new SoftAuthenticator(RP_ID, ORIGIN);
  const addOpts = await post("/api/auth/webauthn/register/options", {}, { withCookie: true });
  check(addOpts.body.excludeCredentials?.length === 1, "signed-in registration excludes existing passkey", addOpts.body.excludeCredentials);
  const added = await post("/api/auth/webauthn/register/verify", { response: second.register(addOpts.body) }, { withCookie: true });
  check(added.status === 200, "second passkey added to the same principal", added.body);
  check(added.body.principal_id === reg.body.principal_id, "second passkey belongs to the same principal");

  // Login.
  const loginOpts = await post("/api/auth/webauthn/login/options", {});
  const assertion = alice.assert(loginOpts.body);
  const login = await post("/api/auth/webauthn/login/verify", { response: assertion });
  check(login.status === 200 && login.body.principal_id === reg.body.principal_id, "passkey login", login.body);
  const replay = await post("/api/auth/webauthn/login/verify", { response: assertion });
  check(replay.status === 400 && replay.body.error === "challenge_invalid", "assertion replay rejected", replay.body);

  const bad = alice.assert((await post("/api/auth/webauthn/login/options", {})).body);
  bad.response.signature = Buffer.from("not a signature").toString("base64url");
  const badRes = await post("/api/auth/webauthn/login/verify", { response: bad });
  check(badRes.status === 401, "forged signature rejected", badRes.body);

  // CLI login with PKCE.
  const p1 = pkce();
  const a1 = await cliAuthorize(alice, p1.challenge);
  const redirect = new URL(a1.body.redirect);
  check(a1.status === 200 && redirect.host === "127.0.0.1:49152" && redirect.pathname === "/callback", "authorize redirects to loopback", a1.body);
  check(!redirect.searchParams.has("token") && redirect.searchParams.get("state") === a1.state, "redirect carries code + state, never a token");
  const code1 = redirect.searchParams.get("code")!;
  const wrong = await post("/api/auth/cli/token", { code: code1, code_verifier: pkce().verifier }, { origin: null });
  check(wrong.status === 400 && wrong.body.error === "invalid_grant", "wrong PKCE verifier rejected", wrong.body);
  const afterWrong = await post("/api/auth/cli/token", { code: code1, code_verifier: p1.verifier }, { origin: null });
  check(afterWrong.status === 400, "code burned after a wrong verifier", afterWrong.body);

  const p2 = pkce();
  const code2 = new URL((await cliAuthorize(alice, p2.challenge)).body.redirect).searchParams.get("code")!;
  const tok = await post("/api/auth/cli/token", { code: code2, code_verifier: p2.verifier }, { origin: null });
  check(tok.status === 200 && /^tdm_cli_[A-Za-z0-9_-]{43}$/.test(tok.body.access_token ?? ""), "CLI session token issued", tok.body);
  check(tok.headers.get("cache-control") === "no-store", "token response is no-store");
  check(JSON.stringify(tok.body.scopes) === JSON.stringify(["git:read", "git:write", "mcp:lease"]), "token carries requested scopes", tok.body.scopes);
  check(tok.body.idle_timeout_days === 30 && Date.parse(tok.body.expires_at) - Date.now() > 89 * 864e5, "90-day absolute / 30-day idle lifetime");
  const again = await post("/api/auth/cli/token", { code: code2, code_verifier: p2.verifier }, { origin: null });
  check(again.status === 400, "code is single-use", again.body);

  // Cloned authenticator: counter goes backwards.
  const clone = await cliAuthorize(alice, pkce().challenge, 1);
  check(clone.status === 401 && clone.body.error === "counter_regressed", "regressed signature counter rejected", clone.body);

  const badParams = await post("/api/auth/cli/authorize", { response: {}, port: 80, state: "x", code_challenge: "short" });
  check(badParams.status === 400 && badParams.body.error === "invalid_request", "invalid CLI params rejected before any lookup");

  const page = await fetch(`${ORIGIN}/cli/auth?port=49152&state=${"s".repeat(16)}&code_challenge=${p2.challenge}&device_label=e2e`);
  const html = await page.text();
  check(page.status === 200 && html.includes("Continue with passkey") && html.includes("127.0.0.1:<!-- -->49152"), "/cli/auth renders the approval card");
  const badPage = await (await fetch(`${ORIGIN}/cli/auth?port=1`)).text();
  check(badPage.includes("This sign-in link is invalid"), "/cli/auth rejects a malformed link");

  console.log(failures ? `${failures} check(s) failed` : "auth e2e: all checks passed");
  process.exit(failures ? 1 : 0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
