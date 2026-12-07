/** Local Tandem control surface; Parallax remains a separate HTTP service. */
import http from "node:http";
import { readFileSync, lstatSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { Queue } from "./queue.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const tokenEqual = (a, b) => {
  const x = Buffer.from(a ?? ""),
    y = Buffer.from(b ?? "");
  return x.length === y.length && timingSafeEqual(x, y);
};
function fixedBackend(raw) {
  const url = new URL(raw.url);
  if (
    url.protocol !== "http:" ||
    url.hostname !== "127.0.0.1" ||
    !url.port ||
    url.pathname !== "/" ||
    url.search ||
    url.hash ||
    url.username ||
    url.password ||
    !/^[A-Z][A-Z0-9_]*TOKEN$/.test(raw.tokenEnv ?? "")
  )
    throw new Error(
      "Backend must be an explicit loopback endpoint and environment credential",
    );
  const token = process.env[raw.tokenEnv];
  if (!/^[A-Za-z0-9_-]{32,256}$/.test(token ?? ""))
    throw new Error("Backend credential unavailable");
  return { url: url.origin, token };
}
export function makeServer(config, queue) {
  if (!/^[A-Za-z0-9_-]{32,256}$/.test(config.token ?? ""))
    throw new Error("Set a private controller token");
  const backends = new Map(
    Object.entries(config.backends ?? {}).map(([id, b]) => {
      if (!/^[a-z][a-z0-9_-]{0,47}$/.test(id))
        throw new Error("Invalid backend ID");
      return [id, fixedBackend(b)];
    }),
  );
  for (const profile of queue.profileList())
    if (profile.backend !== null && !backends.has(profile.backend))
      throw new Error("Profile backend is not configured");
  const sessions = new Map();
  const busyBackends = new Set();
  const assets = new Map([
    ["/", ["text/html", readFileSync(path.join(here, "index.html"))]],
    ["/app.js", ["text/javascript", readFileSync(path.join(here, "app.js"))]],
    ["/style.css", ["text/css", readFileSync(path.join(here, "style.css"))]],
    [
      "/tokens.css",
      [
        "text/css",
        readFileSync(
          path.join(here, "../../..", "packages/cinnabar-tokens/tokens.css"),
        ),
      ],
    ],
  ]);
  const server = http.createServer(async (req, res) => {
    const send = (code, value, extra = {}) => {
      const raw = Buffer.from(JSON.stringify(value));
      res.writeHead(code, {
        "Content-Type": "application/json",
        "Content-Length": raw.length,
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
        ...extra,
      });
      res.end(raw);
    };
    const expectedHost = `127.0.0.1:${server.address().port}`;
    const origin = `http://${expectedHost}`;
    if (
      req.headers.host !== expectedHost ||
      (req.headers.origin && req.headers.origin !== origin)
    ) {
      send(403, { error: "invalid_origin_or_host" });
      return;
    }
    if (req.method === "GET" && assets.has(req.url)) {
      const [type, raw] = assets.get(req.url);
      res.writeHead(200, {
        "Content-Type": type,
        "Content-Length": raw.length,
        "Cache-Control": "no-store",
        "Content-Security-Policy":
          "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
        "X-Content-Type-Options": "nosniff",
        "Referrer-Policy": "no-referrer",
      });
      res.end(raw);
      return;
    }
    if (req.method === "GET" && req.url === "/health") {
      send(200, { ok: true });
      return;
    }
    if (
      req.method !== "POST" ||
      req.headers["content-type"] !== "application/json" ||
      req.headers["transfer-encoding"] ||
      !/^\d+$/.test(req.headers["content-length"] ?? "") ||
      Number(req.headers["content-length"]) > 32768
    ) {
      send(400, { error: "bounded_json_required" });
      return;
    }
    const bearer =
      req.headers.authorization?.startsWith("Bearer ") &&
      tokenEqual(req.headers.authorization.slice(7), config.token);
    const cookieValue = (req.headers.cookie ?? "")
      .split(";")
      .map((x) => x.trim())
      .find((x) => x.startsWith("tandem_control="))
      ?.slice(15);
    const cookie = sessions.get(cookieValue) > Date.now();
    if (!bearer && req.headers.origin !== origin) {
      send(403, { error: "same_origin_required" });
      return;
    }
    if (req.url !== "/api/login" && !bearer && !cookie) {
      send(401, { error: "unauthorized" });
      return;
    }
    let releaseBackend = null;
    try {
      const chunks = [];
      let size = 0;
      for await (const chunk of req) {
        size += chunk.length;
        if (size > 32768) throw new Error("body_limit");
        chunks.push(chunk);
      }
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      if (!body || typeof body !== "object" || Array.isArray(body))
        throw new Error("invalid_request");
      if (req.url === "/api/login") {
        if (!tokenEqual(body.token, config.token)) {
          send(401, { error: "unauthorized" });
          return;
        }
        for (const [key, expires] of sessions)
          if (expires <= Date.now()) sessions.delete(key);
        if (sessions.size >= 16) sessions.delete(sessions.keys().next().value);
        const session = randomBytes(32).toString("base64url");
        sessions.set(session, Date.now() + 8 * 60 * 60 * 1000);
        send(
          200,
          { ok: true },
          {
            "Set-Cookie": `tandem_control=${session}; HttpOnly; SameSite=Strict; Path=/; Max-Age=28800`,
          },
        );
        return;
      }
      if (req.url === "/api/logout") {
        sessions.delete(cookieValue);
        send(
          200,
          { ok: true },
          {
            "Set-Cookie":
              "tandem_control=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0",
          },
        );
        return;
      }
      if (req.url === "/api/snapshot") {
        send(200, {
          jobs: queue.list(),
          profiles: queue.profileList(),
          backends: [...backends.keys()],
        });
        return;
      }
      if (req.url === "/api/jobs") {
        if (
          Object.keys(body).some(
            (k) => !["profile", "prompt", "request_id", "handoff"].includes(k),
          )
        )
          throw new Error("invalid_fields");
        if (body.handoff && !backends.has(body.handoff.backend))
          throw new Error("invalid_handoff");
        send(202, queue.enqueue(body));
        return;
      }
      if (req.url === "/api/cancel" || req.url === "/api/forget") {
        if (typeof body.id !== "string" || !/^[a-f0-9-]{36}$/.test(body.id))
          throw new Error("invalid_job");
        send(
          200,
          req.url.endsWith("cancel")
            ? queue.cancel(body.id)
            : queue.forget(body.id),
        );
        return;
      }
      if (req.url === "/api/parallax") {
        // Browser can choose only the declared backend and narrow operations,
        // never a URL, token, workspace, provider, shell command or approval.
        if (
          Object.keys(body).some(
            (k) =>
              !["backend", "operation", "arguments", "request_id"].includes(k),
          )
        )
          throw new Error("invalid_fields");
        const backend = backends.get(body.backend);
        const routes = {
          status: "/v1/status",
          select: "/v1/tasks/select",
          start: "/v1/tasks/start",
          preview: "/v1/continue/preview",
          accept: "/v1/continue/accept",
          read: "/v1/understanding/read",
        };
        if (
          !backend ||
          !Object.hasOwn(routes, body.operation) ||
          !body.arguments ||
          typeof body.arguments !== "object" ||
          Array.isArray(body.arguments)
        )
          throw new Error("invalid_backend_operation");
        let session = queue.sessionFor(body.backend);
        if (["start", "select", "accept"].includes(body.operation)) {
          if (busyBackends.has(body.backend)) throw new Error("workspace_busy");
          busyBackends.add(body.backend);
          releaseBackend = body.backend;
        }
        if (body.operation === "start") {
          if (
            Object.keys(body.arguments).some(
              (k) => !["goal", "session_id"].includes(k),
            )
          )
            throw new Error("invalid_fields");
          const prior = queue.claimTaskRequest(
            body.request_id,
            body.backend,
            body.arguments.goal,
          );
          if (prior) {
            send(prior.status, prior.payload);
            return;
          }
          session = queue.sessionFor(
            body.backend + ":create:" + body.request_id,
          );
        }
        if (body.operation === "select") {
          if (
            typeof body.arguments.task_id !== "string" ||
            !/^[a-zA-Z0-9_-]{1,64}$/.test(body.arguments.task_id)
          )
            throw new Error("invalid_request");
          session = queue.sessionFor(
            body.backend + ":task:" + body.arguments.task_id,
          );
        }
        const reply = await fetch(backend.url + routes[body.operation], {
          method: "POST",
          headers: {
            Authorization: "Bearer " + backend.token,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            ...body.arguments,
            session_id: session,
          }),
          signal: AbortSignal.timeout(15000),
          redirect: "error",
        });
        // Bound output and do not put upstream content in persistent queue/logs.
        const reader = reply.body.getReader();
        const parts = [];
        let length = 0;
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          length += value.length;
          if (length > 131072) {
            await reader.cancel();
            throw new Error("backend_output_limit");
          }
          parts.push(value);
        }
        const payload = JSON.parse(Buffer.concat(parts).toString("utf8"));
        if (reply.ok && ["start", "select"].includes(body.operation)) {
          const task = payload.task_id ?? payload.selected_task?.task_id;
          if (typeof task !== "string")
            throw new Error("invalid_backend_reply");
          queue.setSession(body.backend, session);
          queue.setSession(body.backend + ":task:" + task, session);
        }
        if (body.operation === "start")
          queue.finishTaskRequest(body.request_id, reply.status, payload);
        send(reply.status, payload);
        return;
      }
      send(404, { error: "not_found" });
    } catch (e) {
      const known = new Set([
        "invalid_job",
        "invalid_handoff",
        "task_creation_uncertain",
        "workspace_busy",
        "request_id_reused",
        "queue_full",
        "job_not_found",
        "job_not_terminal",
        "invalid_request",
        "invalid_fields",
        "invalid_backend_operation",
      ]);
      send(
        ["task_creation_uncertain", "workspace_busy"].includes(e.message)
          ? 409
          : 400,
        {
          error: known.has(e.message) ? e.message : "request_unavailable",
        },
      );
    } finally {
      if (releaseBackend) busyBackends.delete(releaseBackend);
    }
  });
  server.requestTimeout = 10000;
  server.headersTimeout = 5000;
  server.timeout = 20000;
  server.maxConnections = 32;
  return server;
}

export async function main() {
  const file = process.env.TANDEM_CONTROL_CONFIG;
  if (!file || !path.isAbsolute(file))
    throw new Error(
      "Set TANDEM_CONTROL_CONFIG to a private absolute JSON file",
    );
  const info = lstatSync(file);
  if (
    !info.isFile() ||
    info.nlink !== 1 ||
    info.mode & 0o077 ||
    info.size > 65536
  )
    throw new Error(
      "Controller config must be private, single-link and bounded",
    );
  const config = JSON.parse(readFileSync(file, "utf8"));
  if (!path.isAbsolute(config.database ?? ""))
    throw new Error("Use an absolute private database path");
  const port = config.port ?? 8780;
  if (!Number.isInteger(port) || port < 1024 || port > 65535)
    throw new Error("Invalid loopback port");
  const queue = new Queue(config.database, config.profiles ?? {});
  let server;
  try {
    server = makeServer(
      { ...config, token: process.env.TANDEM_CONTROL_TOKEN },
      queue,
    );
  } catch (error) {
    await queue.close();
    throw error;
  }
  try {
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, "127.0.0.1", () => {
        server.removeListener("error", reject);
        resolve();
      });
    });
  } catch (error) {
    await queue.close();
    throw error;
  }
  console.log(`Local control: http://127.0.0.1:${port}`);
  let stopping = false;
  const stop = () => {
    if (stopping) return;
    stopping = true;
    server.close();
    queue.close().finally(() => process.exit(0));
  };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
}
if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
)
  main().catch(() => {
    console.error(
      "Controller failed; check private configuration and local ports.",
    );
    process.exitCode = 1;
  });
