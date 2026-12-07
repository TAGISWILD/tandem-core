/** Private local queue. Fixed executable profiles; prompts enter stdin, never a shell. */
import { DatabaseSync } from "node:sqlite";
import { spawn } from "node:child_process";
import { randomUUID, createHash } from "node:crypto";
import {
  mkdirSync,
  chmodSync,
  realpathSync,
  statSync,
  lstatSync,
  openSync,
  writeFileSync,
  closeSync,
  unlinkSync,
} from "node:fs";
import path from "node:path";

export class Queue {
  constructor(database, profiles, options = {}) {
    if (process.platform === "win32")
      throw new Error("Local process supervision currently requires POSIX");
    this.profiles = new Map();
    for (const [id, raw] of Object.entries(profiles)) {
      if (
        !/^[a-z][a-z0-9_-]{0,47}$/.test(id) ||
        !path.isAbsolute(raw.executable) ||
        !path.isAbsolute(raw.cwd) ||
        !Array.isArray(raw.args) ||
        raw.args.length > 100 ||
        raw.args.some((x) => typeof x !== "string" || x.length > 4096)
      )
        throw new Error("Invalid fixed profile");
      const executable = realpathSync(raw.executable),
        cwd = realpathSync(raw.cwd);
      if (!statSync(executable).isFile() || !statSync(cwd).isDirectory())
        throw new Error("Invalid profile paths");
      const timeout = raw.timeoutMs ?? 300000;
      if (!Number.isInteger(timeout) || timeout < 100 || timeout > 1800000)
        throw new Error("Invalid timeout");
      this.profiles.set(id, {
        executable,
        cwd,
        args: [...raw.args],
        timeout,
        label: String(raw.label ?? id).slice(0, 80),
        backend: raw.backend ?? null,
      });
    }
    const parent = path.dirname(database);
    mkdirSync(parent, { recursive: true, mode: 0o700 });
    if (lstatSync(parent).isSymbolicLink())
      throw new Error("Private state directory cannot be a symlink");
    if (statSync(parent).mode & 0o077)
      throw new Error("Private state directory must be owner-only");
    try {
      const info = lstatSync(database);
      if (!info.isFile() || info.nlink !== 1 || info.mode & 0o077)
        throw new Error("Queue database must be private and single-link");
    } catch (e) {
      if (e.code !== "ENOENT") throw e;
    }
    this.leasePath = database + ".lock";
    this.lease = openSync(this.leasePath, "wx", 0o600);
    writeFileSync(
      this.lease,
      JSON.stringify({ pid: process.pid, created: new Date().toISOString() }),
    );
    try {
      this.db = new DatabaseSync(database);
      chmodSync(database, 0o600);
      const version = this.db.prepare("PRAGMA user_version").get().user_version;
      if (![0, 1, 2, 3].includes(version))
        throw new Error("Unsupported queue version");
      // WAL mode cannot change inside the schema transaction. All schema,
      // recovery updates and the version receipt below commit together.
      this.db.exec(
        "PRAGMA journal_mode=WAL; PRAGMA busy_timeout=1000; PRAGMA secure_delete=ON;",
      );
      this.db.exec("BEGIN IMMEDIATE");
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS job (id TEXT PRIMARY KEY, request_key TEXT NOT NULL UNIQUE, fingerprint TEXT NOT NULL, profile TEXT NOT NULL, prompt TEXT NOT NULL, state TEXT NOT NULL, created TEXT NOT NULL, ended TEXT, exit_code INTEGER, reason TEXT);
        CREATE TABLE IF NOT EXISTS controller_session (backend TEXT PRIMARY KEY, session_id TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS task_request (request_key TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, response TEXT, status INTEGER);
      `);
      if (version < 2) {
        // Recover the exact pre-release partial-upgrade state too: a prior
        // build could commit this column before updating user_version.
        const handoff = this.db
          .prepare("PRAGMA table_info(job)")
          .all()
          .find((column) => column.name === "handoff");
        if (!handoff) this.db.exec("ALTER TABLE job ADD COLUMN handoff TEXT");
        else if (
          handoff.type.toUpperCase() !== "TEXT" ||
          handoff.notnull ||
          handoff.dflt_value !== null
        )
          throw new Error("Unexpected partial queue schema");
      }
      this.db.exec(
        `UPDATE job SET state='interrupted', prompt='', ended=datetime('now'), reason='controller_restarted' WHERE state IN ('queued','starting','running'); PRAGMA user_version=3; COMMIT;`,
      );
    } catch (error) {
      try {
        this.db?.exec("ROLLBACK");
      } catch {
        /* No open migration transaction. */
      }
      this.db?.close();
      closeSync(this.lease);
      unlinkSync(this.leasePath);
      throw error;
    }
    this.active = null;
    this.closed = false;
    this.spawn = options.spawn ?? spawn;
    this.schedule =
      options.schedule ?? (() => queueMicrotask(() => this.pump()));
  }
  sessionFor(backend) {
    const prior = this.db
      .prepare("SELECT session_id FROM controller_session WHERE backend=?")
      .get(backend);
    if (prior) return prior.session_id;
    const id = randomUUID();
    this.db
      .prepare("INSERT INTO controller_session VALUES (?,?)")
      .run(backend, id);
    return id;
  }
  setSession(backend, id) {
    this.db
      .prepare(
        "INSERT INTO controller_session VALUES (?,?) ON CONFLICT(backend) DO UPDATE SET session_id=excluded.session_id",
      )
      .run(backend, id);
  }
  claimTaskRequest(request, backend, goal) {
    if (
      !/^[a-zA-Z0-9_-]{16,80}$/.test(request ?? "") ||
      typeof goal !== "string" ||
      !goal.trim() ||
      goal.length > 4096
    )
      throw new Error("invalid_request");
    const fingerprint = createHash("sha256")
      .update(JSON.stringify([backend, goal]))
      .digest("hex");
    const prior = this.db
      .prepare("SELECT * FROM task_request WHERE request_key=?")
      .get(request);
    if (prior) {
      if (prior.fingerprint !== fingerprint)
        throw new Error("request_id_reused");
      if (prior.response === null) throw new Error("task_creation_uncertain");
      return { status: prior.status, payload: JSON.parse(prior.response) };
    }
    this.db
      .prepare("INSERT INTO task_request VALUES (?,?,NULL,NULL)")
      .run(request, fingerprint);
    return null;
  }
  finishTaskRequest(request, status, payload) {
    this.db
      .prepare(
        "UPDATE task_request SET status=?,response=? WHERE request_key=?",
      )
      .run(status, JSON.stringify(payload), request);
  }
  list() {
    return this.db
      .prepare(
        "SELECT id,profile,state,created,ended,exit_code,reason,handoff FROM job ORDER BY created DESC,id DESC LIMIT 100",
      )
      .all()
      .map((row) => ({
        ...row,
        handoff: row.handoff ? JSON.parse(row.handoff) : null,
      }));
  }
  profileList() {
    return [...this.profiles].map(([id, p]) => ({
      id,
      label: p.label,
      backend: p.backend,
    }));
  }
  enqueue({ profile, prompt, request_id, handoff = null }) {
    if (
      this.closed ||
      !this.profiles.has(profile) ||
      typeof prompt !== "string" ||
      !prompt.trim() ||
      Buffer.byteLength(prompt) > 24000 ||
      !/^[a-zA-Z0-9_-]{16,80}$/.test(request_id ?? "")
    )
      throw new Error("invalid_job");
    if (
      handoff !== null &&
      (typeof handoff !== "object" ||
        Array.isArray(handoff) ||
        Object.keys(handoff).sort().join(",") !==
          "backend,task_id,understanding_id" ||
        handoff.backend !== this.profiles.get(profile).backend ||
        !/^[a-z][a-z0-9_-]{0,47}$/.test(handoff.backend ?? "") ||
        ![handoff.task_id, handoff.understanding_id].every(
          (id) => typeof id === "string" && /^[a-zA-Z0-9_-]{1,64}$/.test(id),
        ))
    )
      throw new Error("invalid_handoff");
    const fingerprint = createHash("sha256")
      .update(
        JSON.stringify(
          handoff === null ? [profile, prompt] : [profile, prompt, handoff],
        ),
      )
      .digest("hex");
    const prior = this.db
      .prepare("SELECT id,fingerprint FROM job WHERE request_key=?")
      .get(request_id);
    if (prior) {
      if (prior.fingerprint !== fingerprint)
        throw new Error("request_id_reused");
      return { id: prior.id, duplicate: true };
    }
    if (
      this.db
        .prepare(
          "SELECT count(*) n FROM job WHERE state IN ('queued','starting','running')",
        )
        .get().n >= 32
    )
      throw new Error("queue_full");
    const id = randomUUID();
    this.db
      .prepare(
        "INSERT INTO job (id,request_key,fingerprint,profile,prompt,state,created,handoff) VALUES (?,?,?,?,?,'queued',?,?)",
      )
      .run(
        id,
        request_id,
        fingerprint,
        profile,
        prompt,
        new Date().toISOString(),
        handoff === null ? null : JSON.stringify(handoff),
      );
    this.schedule();
    return { id, duplicate: false };
  }
  signal(child, signal) {
    try {
      if (child.pid) process.kill(-child.pid, signal);
    } catch (e) {
      if (e.code === "ESRCH") return;
      // Group signaling can be refused by the OS. Stop the owned leader when
      // possible, and never crash the controller or claim termination early.
      try {
        child.kill(signal);
      } catch {
        if (this.active?.child === child) {
          this.active.reason = "stop_failed";
          try {
            this.db
              .prepare("UPDATE job SET reason='stop_failed' WHERE id=?")
              .run(this.active.id);
          } catch {
            console.error(
              "Active job could not be signalled; inspect local processes.",
            );
          }
        }
        // Keep the worker occupied until the process actually closes.
      }
    }
  }
  stopActive(reason) {
    if (!this.active || this.active.reason !== null) return;
    if (
      this.active.child.exitCode !== null ||
      this.active.child.signalCode !== null
    )
      return;
    this.active.reason ??= reason;
    this.signal(this.active.child, "SIGTERM");
    const active = this.active;
    active.force ??= setTimeout(() => {
      if (
        this.active === active &&
        active.child.exitCode === null &&
        active.child.signalCode === null
      )
        this.signal(active.child, "SIGKILL");
    }, 1500).unref();
  }
  cancel(id) {
    const row = this.db.prepare("SELECT state FROM job WHERE id=?").get(id);
    if (!row) throw new Error("job_not_found");
    if (row.state === "queued")
      this.db
        .prepare(
          "UPDATE job SET state='cancelled',prompt='',ended=? WHERE id=? AND state='queued'",
        )
        .run(new Date().toISOString(), id);
    else if (this.active?.id === id) this.stopActive("cancelled");
    return { id };
  }
  forget(id) {
    const row = this.db.prepare("SELECT state FROM job WHERE id=?").get(id);
    if (!row || ["queued", "starting", "running"].includes(row.state))
      throw new Error("job_not_terminal");
    this.db.exec("PRAGMA secure_delete=ON");
    this.db
      .prepare(
        "UPDATE job SET prompt='',fingerprint='',reason='forgotten' WHERE id=?",
      )
      .run(id);
    return { id };
  }
  pump() {
    if (this.closed || this.active) return;
    const job = this.db
      .prepare(
        "SELECT * FROM job WHERE state='queued' ORDER BY created,id LIMIT 1",
      )
      .get();
    if (!job) return;
    const p = this.profiles.get(job.profile);
    this.db
      .prepare("UPDATE job SET state='starting' WHERE id=? AND state='queued'")
      .run(job.id);
    try {
      if (
        !p ||
        realpathSync(p.cwd) !== p.cwd ||
        realpathSync(p.executable) !== p.executable
      )
        throw new Error("profile_path_changed");
      const env = {};
      for (const key of ["HOME", "PATH", "LANG", "TMPDIR", "USER"])
        if (process.env[key]) env[key] = process.env[key];
      // No control-plane credentials or arbitrary parent environment enter the agent.
      const child = this.spawn(p.executable, p.args, {
        cwd: p.cwd,
        env,
        shell: false,
        detached: true,
        stdio: ["pipe", "pipe", "pipe"],
      });
      const active = (this.active = {
        id: job.id,
        child,
        reason: null,
        bytes: 0,
        force: null,
      });
      this.db.prepare("UPDATE job SET state='running' WHERE id=?").run(job.id);
      active.timer = setTimeout(
        () => this.stopActive("timeout"),
        p.timeout,
      ).unref();
      const discard = (data) => {
        active.bytes += data.length;
        if (active.bytes > 1048576) this.stopActive("output_limit");
      };
      child.stdout.on("data", discard);
      child.stderr.on("data", discard);
      child.stdin.on("error", () => {});
      child.on("error", () => {
        active.reason ??= "spawn_failed";
      });
      child.on("exit", () => {
        // Output is discarded. Do not let daemonized descendants holding these
        // pipes keep the queue stuck after the foreground leader is reaped.
        child.stdout.destroy();
        child.stderr.destroy();
        child.stdin.destroy();
      });
      child.on("close", (code) => {
        clearTimeout(active.timer);
        clearTimeout(active.force);
        // Never signal a reaped leader's group: its numeric ID may be reused.
        // Profiles must stay in the foreground and wait for their descendants.
        const state =
          active.reason === "cancelled"
            ? "cancelled"
            : !active.reason && code === 0
              ? "succeeded"
              : "failed";
        this.db
          .prepare(
            "UPDATE job SET state=?,prompt='',ended=?,exit_code=?,reason=? WHERE id=?",
          )
          .run(state, new Date().toISOString(), code, active.reason, job.id);
        this.active = null;
        if (!this.closed) this.schedule();
        else {
          this.db.close();
          this.onClosed?.();
        }
      });
      const reference = job.handoff ? JSON.parse(job.handoff) : null;
      const instruction = reference
        ? `Parallax continuation reference (metadata only): ${JSON.stringify(reference)}\nUse your own approved Parallax MCP connection in this configured workspace. Inspect this task and understanding ID, check freshness and ownership, and request continuation explicitly. Do not assume this reference grants access or ownership. If IDs or workspace do not match, stop. Save your updated understanding before finishing.\n\nUser request:\n`
        : "";
      child.stdin.end(instruction + job.prompt);
    } catch {
      this.db
        .prepare(
          "UPDATE job SET state='failed',prompt='',reason='profile_or_spawn_unavailable',ended=? WHERE id=?",
        )
        .run(new Date().toISOString(), job.id);
      this.active = null;
      this.schedule();
    }
  }
  release() {
    closeSync(this.lease);
    unlinkSync(this.leasePath);
  }
  close() {
    if (this.closing) return this.closing;
    this.closed = true;
    if (!this.active) {
      this.db.close();
      this.release();
      return (this.closing = Promise.resolve());
    }
    return (this.closing = new Promise((resolve) => {
      this.onClosed = () => {
        this.release();
        resolve();
      };
      this.stopActive("controller_stopped");
    }));
  }
}
