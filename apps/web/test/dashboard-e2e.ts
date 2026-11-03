// Mission Control plumbing end to end, through the Nginx edge, events-gw and
// Postgres: passkey session -> snapshot -> ws_ticket -> /api/events, plus
// live events and telemetry, and isolation between two workspaces.
//
//   TANDEM_E2E_ORIGIN=http://localhost:8797 TANDEM_E2E_INVITES=<inviteA>,<inviteB> node test/dashboard-e2e.ts

import { SoftAuthenticator } from "./soft-authenticator.ts";

const ORIGIN = process.env.TANDEM_E2E_ORIGIN ?? "http://localhost:8797";
const [INVITE_A, INVITE_B] = (process.env.TANDEM_E2E_INVITES ?? "").split(",");
const RP_ID = new URL(ORIGIN).hostname;

let failures = 0;
function check(cond: boolean, what: string, detail?: unknown) {
  if (cond) console.log(`  ok   ${what}`);
  else {
    failures++;
    console.log(`  FAIL ${what}`, detail ?? "");
  }
}

async function session(invite: string, name: string) {
  let cookie = "";
  const post = async (path: string, body: unknown) => {
    const res = await fetch(ORIGIN + path, {
      method: "POST",
      headers: { "content-type": "application/json", origin: ORIGIN, ...(cookie ? { cookie } : {}) },
      body: JSON.stringify(body),
    });
    const set = res.headers.get("set-cookie");
    if (set) cookie = set.split(";")[0];
    return { status: res.status, body: await res.json().catch(() => ({})) };
  };
  const auth = new SoftAuthenticator(RP_ID, ORIGIN);
  const opts = await post("/api/auth/webauthn/register/options", { invite_code: invite, display_name: name });
  const reg = await post("/api/auth/webauthn/register/verify", { invite_code: invite, display_name: name, response: auth.register(opts.body) });
  if (reg.status !== 200) throw new Error(`registration failed: ${JSON.stringify(reg.body)}`);
  return { post, get: (path: string) => fetch(ORIGIN + path, { headers: { cookie } }), workspace: reg.body.workspace };
}

function socket(ticket: string) {
  const frames: any[] = [];
  const url = ORIGIN.replace(/^http/, "ws") + "/api/events";
  const ws = new WebSocket(url, ["tandem-v1", `token.${ticket}`]);
  ws.onmessage = (m) => frames.push(JSON.parse(String(m.data)));
  const opened = new Promise<void>((resolve, reject) => {
    ws.onopen = () => resolve();
    ws.onerror = () => reject(new Error("websocket failed"));
  });
  return { ws, frames, opened };
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(pred: () => boolean, ms = 8000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (pred()) return true;
    await wait(100);
  }
  return false;
}

async function main() {
  if (!INVITE_A || !INVITE_B) throw new Error("TANDEM_E2E_INVITES=<a>,<b> is required");
  console.log(`dashboard e2e against ${ORIGIN}`);

  const anon = await fetch(`${ORIGIN}/api/dashboard/snapshot`);
  check(anon.status === 401, "snapshot requires a session");
  const anonTicket = await fetch(`${ORIGIN}/api/dashboard/ticket`, { method: "POST", headers: { origin: ORIGIN } });
  check(anonTicket.status === 401, "ticket requires a session");
  const page = await fetch(`${ORIGIN}/control`, { redirect: "manual" });
  check(page.status === 307 && page.headers.get("location")?.endsWith("/login?next=/control") === true, "/control redirects to /login");

  const a = await session(INVITE_A, "Alice");
  const b = await session(INVITE_B, "Bob");

  const snap = await a.get("/api/dashboard/snapshot");
  const snapBody = await snap.json();
  check(snap.status === 200 && snapBody.workspace?.slug === a.workspace.slug, "snapshot is scoped to the session's workspace", snapBody.workspace);
  check(Array.isArray(snapBody.merges) && Array.isArray(snapBody.events), "snapshot carries queue rows and events");
  const html = await (await a.get("/control")).text();
  check(html.includes("Mission Control") && html.includes("cn-card"), "/control renders with Cinnabar components");

  const crossOrigin = await fetch(`${ORIGIN}/api/dashboard/ticket`, { method: "POST", headers: { origin: "https://evil.example" } });
  check(crossOrigin.status === 403, "ticket minting is same-origin only");

  const t1 = await a.post("/api/dashboard/ticket", {});
  check(t1.status === 200 && /^tdm_wst_/.test(t1.body.ticket), "ticket minted", t1.body);
  const sa = socket(t1.body.ticket);
  await sa.opened;
  check(sa.ws.protocol === "tandem-v1", "gateway accepts the ticket via subprotocol");
  const sb = socket((await b.post("/api/dashboard/ticket", {})).body.ticket);
  await sb.opened;
  for (const s of [sa, sb]) s.ws.send(JSON.stringify({ op: "SUBSCRIBE", trace_id: "e2e", payload: { topics: ["*", "telemetry"] } }));
  await wait(300);

  // Minting another ticket appends auth.token_issued in A's workspace; the
  // outbox must deliver it to A's socket and never to B's.
  await a.post("/api/dashboard/ticket", {});
  const gotA = await until(() => sa.frames.some((f) => f.op === "EVENT" && f.payload?.type === "auth.token_issued"));
  check(gotA, "live event from Postgres reaches the workspace's socket");
  await wait(500);
  const leaked = sb.frames.filter((f) => f.op === "EVENT" && f.payload?.workspace_id !== undefined && f.payload.workspace_id !== b.workspace.id);
  check(leaked.length === 0, "the other workspace's socket sees none of it", leaked.slice(0, 1));

  // A laptop heartbeat over A's socket comes back stamped with A's workspace.
  sa.ws.send(JSON.stringify({ op: "TELEMETRY", payload: {
    node_id: "e2e-mbp", timestamp: Date.now(), os: "darwin", arch: "arm64", workspace_id: "spoofed",
    cpu: { core_count: 10, utilization_percent: 37, load_average_1m: 2, normalized_load: 0.2 },
    memory: { total_bytes: 32e9, available_bytes: 12e9, utilization_percent: 62 },
    accelerator: { type: "apple_silicon_metal", vram_total_bytes: 0, vram_free_bytes: 0, gpu_utilization_percent: 5 },
    thermals: { is_throttling: false, thermal_level: "nominal" }, power: { source: "ac_connected" },
    active_agents: ["claude"], local_models_available: [],
  } }));
  const tel = await until(() => sa.frames.some((f) => f.op === "TELEMETRY" && f.payload?.node_id === "e2e-mbp"));
  const frame = sa.frames.find((f) => f.op === "TELEMETRY" && f.payload?.node_id === "e2e-mbp");
  check(tel && frame.payload.workspace_id === a.workspace.id, "telemetry is stamped with the sender's workspace", frame?.payload?.workspace_id);
  await wait(300);
  check(!sb.frames.some((f) => f.op === "TELEMETRY" && f.payload?.node_id === "e2e-mbp"), "telemetry does not cross workspaces");

  const bogus = socket("tdm_wst_not-a-real-ticket");
  check(await bogus.opened.then(() => false, () => true), "an unknown ticket is refused");

  for (const s of [sa, sb]) s.ws.close();
  console.log(failures ? `${failures} check(s) failed` : "dashboard e2e: all checks passed");
  process.exit(failures ? 1 : 0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
