import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { Queue } from "../src/queue.mjs";
import { makeServer } from "../src/server.mjs";
const token = "t".repeat(48);
function fixture(
  t,
  args = [
    "-e",
    "process.stdin.resume();process.stdin.on('end',()=>process.exit(0));",
  ],
  timeoutMs = 3000,
  options = {},
) {
  const root = mkdtempSync(path.join(os.tmpdir(), "tandem-control-"));
  const q = new Queue(
    path.join(root, "jobs.sqlite"),
    { probe: { executable: process.execPath, args, cwd: root, timeoutMs } },
    options,
  );
  t.after(async () => {
    await q.close();
    rmSync(root, { recursive: true, force: true });
  });
  return { root, q };
}
async function until(q, id, state) {
  for (let i = 0; i < 100; i++) {
    const j = q.list().find((j) => j.id === id);
    if (state.includes(j.state)) return j;
    await new Promise((r) => setTimeout(r, 30));
  }
  throw Error("job did not reach " + state);
}

test("prompt is stdin data; output is not persisted; credentials do not enter the child", async (t) => {
  const script =
    "let s='';process.stdin.on('data',d=>s+=d);process.stdin.on('end',()=>{require('node:fs').writeFileSync('received.json',JSON.stringify({s,token:process.env.TANDEM_CONTROL_TOKEN}));console.log('OUTPUT_PRIVATE_MARKER');});";
  const { root, q } = fixture(t, ["-e", script]);
  process.env.TANDEM_CONTROL_TOKEN = token;
  const prompt = "literal $(touch OWNED) `touch OWNED2`";
  const { id } = q.enqueue({
    profile: "probe",
    prompt,
    request_id: "request_0000000001",
  });
  assert.equal(
    (await until(q, id, ["succeeded", "failed"])).state,
    "succeeded",
  );
  assert.deepEqual(
    JSON.parse(readFileSync(path.join(root, "received.json"), "utf8")),
    { s: prompt },
  );
  assert.equal(
    q.db.prepare("SELECT prompt FROM job WHERE id=?").get(id).prompt,
    "",
  );
  assert(!JSON.stringify(q.list()).includes(prompt));
  assert(
    !readFileSync(path.join(root, "jobs.sqlite")).includes(
      Buffer.from("OUTPUT_PRIVATE_MARKER"),
    ),
  );
});
test("idempotent submit rejects a different payload with the same request ID", async (t) => {
  const { q } = fixture(t, undefined, 3000, { schedule: () => {} });
  const body = {
    profile: "probe",
    prompt: "hello",
    request_id: "request_0000000002",
  };
  const first = q.enqueue(body);
  assert.equal(q.enqueue(body).id, first.id);
  assert.throws(
    () => q.enqueue({ ...body, prompt: "different" }),
    /request_id_reused/,
  );
  assert.throws(
    () => q.enqueue({ ...body, profile: "arbitrary_shell" }),
    /invalid_job/,
  );
  assert.throws(() => new Queue(q.leasePath.slice(0, -5), {}), /EEXIST/);
});
test("cancel and timeout terminate supervised process groups", async (t) => {
  const { q } = fixture(t, ["-e", "setInterval(()=>{},1000)"], 400);
  const a = q.enqueue({
    profile: "probe",
    prompt: "x",
    request_id: "request_0000000003",
  });
  await until(q, a.id, ["running"]);
  q.cancel(a.id);
  assert.equal((await until(q, a.id, ["cancelled"])).reason, "cancelled");
  const b = q.enqueue({
    profile: "probe",
    prompt: "x",
    request_id: "request_0000000004",
  });
  assert.equal((await until(q, b.id, ["failed"])).reason, "timeout");
});
test("restart marks queued work interrupted and never replays it", async (t) => {
  const { q, root } = fixture(t, undefined, 3000, { schedule: () => {} });
  const { id } = q.enqueue({
    profile: "probe",
    prompt: "x",
    request_id: "request_0000000005",
  });
  await q.close();
  const next = new Queue(
    path.join(root, "jobs.sqlite"),
    {},
    { schedule: () => {} },
  );
  assert.equal(next.list().find((j) => j.id === id).state, "interrupted");
  next.forget(id);
  assert.equal(
    next.db.prepare("SELECT prompt FROM job WHERE id=?").get(id).prompt,
    "",
  );
  await next.close();
});
test("server enforces same origin, session expiry boundary and fixed backend routes", async (t) => {
  const { q } = fixture(t);
  const server = makeServer({ token, backends: {} }, q);
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => new Promise((r) => server.close(r)));
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = (route, body, headers = {}) =>
    fetch(base + route, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: base, ...headers },
      body: JSON.stringify(body),
    });
  assert.equal((await post("/api/snapshot", {})).status, 401);
  assert.equal(
    (await post("/api/login", { token }, { Origin: "http://evil.test" }))
      .status,
    403,
  );
  const login = await post("/api/login", { token });
  assert.equal(login.status, 200);
  const cookie = login.headers.get("set-cookie");
  assert(cookie.includes("HttpOnly"));
  assert(cookie.includes("SameSite=Strict"));
  const headers = { Cookie: cookie.split(";")[0] };
  const snap = await post("/api/snapshot", {}, headers);
  assert.equal(snap.status, 200);
  assert(!JSON.stringify(await snap.json()).includes(token));
  assert.equal(
    (
      await post(
        "/api/parallax",
        { backend: "http://evil.test", operation: "approve", arguments: {} },
        headers,
      )
    ).status,
    400,
  );
  assert.equal(
    (
      await post(
        "/api/jobs",
        {
          profile: "probe",
          prompt: "x",
          request_id: "request_0000000006",
          command: "rm -rf",
        },
        headers,
      )
    ).status,
    400,
  );
  assert.equal((await post("/api/logout", {}, headers)).status, 200);
  assert.equal((await post("/api/snapshot", {}, headers)).status, 401);
});

test("large output fails boundedly without retaining raw output", async (t) => {
  const { q } = fixture(t, [
    "-e",
    "process.stdin.resume();process.stdin.on('end',()=>{process.stdout.write('PRIVATE_OUTPUT'.repeat(180000));setInterval(()=>{},1000);});",
  ]);
  const { id } = q.enqueue({
    profile: "probe",
    prompt: "x",
    request_id: "request_0000000007",
  });
  assert.equal((await until(q, id, ["failed"])).reason, "output_limit");
  assert(!JSON.stringify(q.list()).includes("PRIVATE_OUTPUT"));
});

test("proxy reaches only a configured loopback backend; backend credential stays server-side", async (t) => {
  const http = await import("node:http");
  let received;
  const upstream = http.createServer(async (req, res) => {
    const parts = [];
    for await (const part of req) parts.push(part);
    received = {
      path: req.url,
      authorization: req.headers.authorization,
      origin: req.headers.origin,
      body: JSON.parse(Buffer.concat(parts)),
    };
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ selected_task: { task_id: "probe" } }));
  });
  await new Promise((r) => upstream.listen(0, "127.0.0.1", r));
  t.after(() => new Promise((r) => upstream.close(r)));
  process.env.PARALLAX_TEST_TOKEN = "p".repeat(48);
  const { q } = fixture(t);
  const server = makeServer(
    {
      token,
      backends: {
        probe: {
          url: `http://127.0.0.1:${upstream.address().port}`,
          tokenEnv: "PARALLAX_TEST_TOKEN",
        },
      },
    },
    q,
  );
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => new Promise((r) => server.close(r)));
  const reply = await fetch(
    `http://127.0.0.1:${server.address().port}/api/parallax`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer " + token,
      },
      body: JSON.stringify({
        backend: "probe",
        operation: "status",
        arguments: { session_id: "session" },
      }),
    },
  );
  assert.equal(reply.status, 200);
  assert(!JSON.stringify(await reply.json()).includes("p".repeat(48)));
  assert.equal(received.path, "/v1/status");
  assert.equal(received.authorization, "Bearer " + "p".repeat(48));
  assert.equal(received.origin, undefined);
  assert.throws(
    () =>
      makeServer(
        {
          token,
          backends: {
            bad: {
              url: "http://attacker.test",
              tokenEnv: "PARALLAX_TEST_TOKEN",
            },
          },
        },
        q,
      ),
    /loopback/,
  );
});

test("normal foreground completion never signals a reaped process group", async (t) => {
  const { q } = fixture(t);
  const signals = [];
  q.signal = (_child, signal) => signals.push(signal);
  const { id } = q.enqueue({
    profile: "probe",
    prompt: "x",
    request_id: "request_0000000008",
  });
  assert.equal((await until(q, id, ["succeeded"])).state, "succeeded");
  assert.deepEqual(signals, []);
});
