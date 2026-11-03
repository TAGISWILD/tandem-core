/**
 * `tandem watch`: shares what the AI agents on this machine are doing in
 * this repository with its Tandem board, live.
 *
 * It tails the session logs Claude Code (~/.claude/projects) and Codex
 * (~/.codex/sessions) already write, keeps only sessions whose working
 * directory is inside this repository, and extracts:
 *   - the agent's plan / step list (Claude Code TodoWrite and plan updates,
 *     Codex update_plan) with each step's status
 *   - its latest progress message to you (one short note)
 *   - reasoning, only with --share-thinking, and only what the log holds in
 *     plain text (Codex encrypts its raw reasoning; Claude may redact it)
 * Prompts, file contents and tool output are never sent. Notes and reasoning
 * pass through a secret scrubber first.
 */

import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { NativeKeyring } from "./keyring.ts";

export interface Step {
  step: string;
  status: "pending" | "in_progress" | "completed";
}

export interface SessionState {
  source: "Claude Code" | "Codex";
  session: string;
  cwd: string | null;
  plan: Step[];
  note: string | null;
  thinking: string | null;
  title: string | null;
}

// ── API ────────────────────────────────────────────────────────────────

export interface Api {
  base: string;
  token: string;
  call<T = any>(action: string, body: unknown): Promise<T>;
}

export async function api(): Promise<Api> {
  const host = process.env.TANDEM_API_HOST ?? process.env.TANDEM_AUTH_HOST ?? "tandem.ethiccode.in";
  const base = `${/^(localhost|127\.0\.0\.1)(:|$)/.test(host) ? "http" : "https"}://${host}`;
  const token = process.env.TANDEM_TOKEN ?? (await NativeKeyring.getCredentials())?.token;
  if (!token) throw new Error("not signed in: run `tandem login` (or set TANDEM_TOKEN)");
  return {
    base,
    token,
    async call(action, body) {
      const res = await fetch(`${base}/api/v1/${action}`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(15_000),
      });
      const data = (await res.json().catch(() => ({}))) as any;
      if (!res.ok) throw new Error(data.message ?? `${action} failed (${res.status})`);
      return data;
    },
  };
}

function git(cwd: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) =>
    execFile("git", args, { cwd }, (err, out) => (err ? reject(err) : resolve(out.toString().trim()))),
  );
}

/** The Tandem repo this directory belongs to, from its git remotes (or --repo). */
export async function resolveRepo(client: Api, cwd: string, explicit?: string): Promise<{ repo: string; root: string; workspace: string; remote: string | null }> {
  const root = await git(cwd, ["rev-parse", "--show-toplevel"]).catch(() => cwd);
  const remotes = (await git(root, ["remote", "-v"]).catch(() => "")).split("\n").map((l) => l.split(/\s+/)[1]).filter(Boolean);
  for (const remote of explicit ? [""] : [...new Set(remotes)]) {
    const who = await client.call("whoami", { remote });
    if (explicit) {
      if (!who.repos.includes(explicit)) throw new Error(`no repository "${explicit}" in ${who.workspace}`);
      const match = remotes.find((r) => r.includes(`/git/${who.workspace}/${explicit}`)) ?? null;
      return { repo: explicit, root, workspace: who.workspace, remote: match };
    }
    if (who.repo) return { repo: who.repo, root, workspace: who.workspace, remote };
  }
  throw new Error("this directory isn't a clone of a Tandem repository; pass --repo <name>");
}

// ── Fleet heartbeat ────────────────────────────────────────────────────

let lastCpu = os.cpus().map((c) => c.times);

/** CPU % since the previous sample, across all cores. */
function cpuPercent(): number {
  const now = os.cpus().map((c) => c.times);
  let busy = 0;
  let total = 0;
  now.forEach((t, i) => {
    const p = lastCpu[i] ?? t;
    const idle = t.idle - p.idle;
    const all = t.user + t.nice + t.sys + t.irq + t.idle - (p.user + p.nice + p.sys + p.irq + p.idle);
    busy += all - idle;
    total += all;
  });
  lastCpu = now;
  return total > 0 ? Math.round((busy / total) * 100) : 0;
}

/** Memory in use %. macOS keeps freeable cache "used", so count free + inactive + speculative pages there. */
function memoryPercent(): Promise<number> {
  const fallback = Math.round((1 - os.freemem() / os.totalmem()) * 100);
  if (process.platform !== "darwin") return Promise.resolve(fallback);
  return new Promise((resolve) =>
    execFile("vm_stat", (err, out) => {
      if (err) return resolve(fallback);
      const text = out.toString();
      const size = Number(/page size of (\d+)/.exec(text)?.[1] ?? 4096);
      const pages = (k: string) => Number(new RegExp(`${k}:\\s+(\\d+)`).exec(text)?.[1] ?? 0);
      const free = (pages("Pages free") + pages("Pages inactive") + pages("Pages speculative")) * size;
      resolve(Math.max(0, Math.min(100, Math.round((1 - free / os.totalmem()) * 100))));
    }),
  );
}

function onPath(bin: string): Promise<boolean> {
  return new Promise((r) => execFile(process.platform === "win32" ? "where" : "which", [bin], (err) => r(!err)));
}

/**
 * Reports this machine to Mission Control's Fleet every 5 s while `tandem
 * run` or `tandem watch` is running: host, OS, CPU and memory use, which
 * agents it can start, and what it's busy with.
 */
export async function startHeartbeat(client: Api, repo: string, mode: "run" | "watch", busy: () => string | null): Promise<() => void> {
  const agents = [
    ...((await onPath("claude")) ? ["Claude Code"] : []),
    ...((await onPath("codex")) ? ["Codex"] : []),
  ];
  const machine = NativeKeyring.getDeviceId();
  const host = os.hostname().replace(/\.local$/, "");
  const beat = async () =>
    client
      .call("heartbeat", {
        machine_id: machine,
        host,
        os: process.platform,
        arch: process.arch,
        cpu: cpuPercent(),
        memory: await memoryPercent(),
        agents,
        mode,
        repo,
        busy: busy(),
      })
      .catch(() => {});
  void beat();
  const id = setInterval(beat, 5000);
  id.unref?.();
  return () => clearInterval(id);
}

// ── Scrubbing ──────────────────────────────────────────────────────────

const SECRETS = [
  /tdm_[a-z]+_[A-Za-z0-9_-]{20,}/g,
  /gh[pousr]_[A-Za-z0-9]{20,}/g,
  /github_pat_[A-Za-z0-9_]{20,}/g,
  /sk-[A-Za-z0-9_-]{20,}/g,
  /AKIA[0-9A-Z]{16}/g,
  /xox[baprs]-[A-Za-z0-9-]{10,}/g,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
  /\b(password|passwd|secret|token|api[_-]?key)\s*[:=]\s*\S+/gi,
];

export function scrub(text: string | null, max: number): string | null {
  if (!text) return null;
  let t = text;
  for (const re of SECRETS) t = t.replace(re, (m) => (/[:=]/.test(m) && !m.startsWith("-----") ? m.replace(/([:=]\s*)\S+$/, "$1[redacted]") : "[redacted]"));
  t = t.trim();
  return t ? t.slice(0, max) : null;
}

// ── Parsing ────────────────────────────────────────────────────────────

const status = (s: unknown): Step["status"] =>
  s === "completed" || s === "done" ? "completed" : s === "in_progress" || s === "doing" ? "in_progress" : "pending";

const steps = (list: unknown, key: string): Step[] =>
  Array.isArray(list)
    ? list
        .filter((x) => x && typeof x === "object" && typeof (x as any)[key] === "string")
        .slice(0, 100)
        .map((x: any) => ({ step: String(x[key]).slice(0, 300), status: status(x.status) }))
    : [];

/** Applies one Claude Code transcript line to the session state. */
export function applyClaudeLine(s: SessionState, line: any, shareThinking: boolean): boolean {
  if (line?.cwd && !s.cwd) s.cwd = line.cwd;
  if (line?.type !== "assistant" || !Array.isArray(line.message?.content)) return false;
  let changed = false;
  for (const block of line.message.content) {
    if (block?.type === "tool_use") {
      const input = block.input ?? {};
      if (block.name === "TodoWrite" && Array.isArray(input.todos)) {
        s.plan = steps(input.todos, "content");
        changed = true;
      } else if (/update_plan$/.test(block.name) && Array.isArray(input.items)) {
        s.plan = steps(input.items, "content");
        changed = true;
      } else if (/update_plan$/.test(block.name) && s.plan.length && (input.advance || input.done || input.start)) {
        // Incremental updates: {advance} completes the current step and starts the next.
        const i = s.plan.findIndex((p) => p.status === "in_progress");
        if (input.advance && i >= 0) {
          s.plan[i].status = "completed";
          if (s.plan[i + 1]) s.plan[i + 1].status = "in_progress";
        }
        for (const n of Array.isArray(input.done) ? input.done : []) if (s.plan[n - 1]) s.plan[n - 1].status = "completed";
        if (typeof input.start === "number" && s.plan[input.start - 1]) s.plan[input.start - 1].status = "in_progress";
        changed = true;
      } else if (block.name === "ExitPlanMode" && typeof input.plan === "string") {
        s.title = input.plan.split("\n").find((l: string) => l.trim())?.replace(/^#+\s*/, "").slice(0, 200) ?? s.title;
        s.note = `Proposed a plan:\n${input.plan}`;
        changed = true;
      }
    } else if (block?.type === "text" && typeof block.text === "string" && block.text.trim()) {
      s.note = block.text;
      changed = true;
    } else if (shareThinking && block?.type === "thinking" && typeof block.thinking === "string" && block.thinking.trim()) {
      s.thinking = block.thinking;
      changed = true;
    }
  }
  return changed;
}

/** Applies one Codex rollout line to the session state. */
export function applyCodexLine(s: SessionState, line: any, shareThinking: boolean): boolean {
  const p = line?.payload;
  if (line?.type === "session_meta") {
    s.cwd = p?.cwd ?? s.cwd;
    return false;
  }
  if (line?.type !== "response_item" || !p) return false;
  if (p.type === "function_call" && p.name === "update_plan") {
    try {
      const args = JSON.parse(p.arguments ?? "{}");
      s.plan = steps(args.plan, "step");
      if (typeof args.explanation === "string" && args.explanation.trim()) s.note = args.explanation;
      return true;
    } catch {
      return false;
    }
  }
  if (p.type === "message" && p.role === "assistant" && Array.isArray(p.content)) {
    const text = p.content.filter((c: any) => c?.type === "output_text").map((c: any) => c.text).join("\n");
    if (text.trim()) {
      s.note = text;
      return true;
    }
  }
  if (shareThinking && p.type === "reasoning" && Array.isArray(p.summary)) {
    const text = p.summary.map((x: any) => x?.text).filter(Boolean).join("\n");
    if (text.trim()) {
      s.thinking = text;
      return true;
    }
  }
  return false;
}

// ── Watching ───────────────────────────────────────────────────────────

interface Tail {
  file: string;
  offset: number;
  partial: string;
  state: SessionState;
  dirty: boolean;
  inside: boolean | null;
}

const home = () => process.env.TANDEM_AGENT_HOME ?? os.homedir();

async function listFiles(dir: string, depth: number, out: string[] = []): Promise<string[]> {
  const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isDirectory() && depth > 0) await listFiles(p, depth - 1, out);
    else if (e.isFile() && e.name.endsWith(".jsonl")) out.push(p);
  }
  return out;
}

async function candidates(sinceMs: number): Promise<{ file: string; source: SessionState["source"] }[]> {
  const claude = await listFiles(path.join(home(), ".claude", "projects"), 1);
  const codex = await listFiles(path.join(home(), ".codex", "sessions"), 4);
  const out: { file: string; source: SessionState["source"] }[] = [];
  for (const [files, source] of [[claude, "Claude Code"], [codex, "Codex"]] as const) {
    for (const file of files) {
      const st = await fs.stat(file).catch(() => null);
      if (st && st.mtimeMs >= sinceMs) out.push({ file, source });
    }
  }
  return out;
}

const within = (cwd: string | null, root: string) => !!cwd && (cwd === root || cwd.startsWith(root + path.sep));

export interface WatchOptions {
  repo?: string;
  once?: boolean;
  shareThinking?: boolean;
  sinceHours?: number;
  intervalMs?: number;
  log?: (line: string) => void;
}

export async function watch(opts: WatchOptions = {}): Promise<void> {
  const log = opts.log ?? ((l: string) => console.log(l));
  const client = await api();
  const { repo, root, workspace } = await resolveRepo(client, process.cwd(), opts.repo);
  const realRoot = await fs.realpath(root).catch(() => root);
  log(`Sharing agent plans and progress for ${workspace}/${repo} (${realRoot})`);
  if (!opts.once) await startHeartbeat(client, repo, "watch", () => null);
  log(opts.shareThinking ? "Reasoning summaries: shared when the log has them in plain text." : "Reasoning: not shared (add --share-thinking to share).");

  const tails = new Map<string, Tail>();
  const since = Date.now() - (opts.sinceHours ?? 24) * 3600_000;
  let lastSent = new Map<string, string>();

  const scan = async () => {
    for (const { file, source } of await candidates(since)) {
      if (!tails.has(file)) {
        const session = path.basename(file, ".jsonl").replace(/^rollout-[\dT:-]+-/, "").slice(0, 120);
        tails.set(file, { file, offset: 0, partial: "", dirty: false, inside: null, state: { source, session, cwd: null, plan: [], note: null, thinking: null, title: null } });
      }
    }
    for (const t of tails.values()) {
      const st = await fs.stat(t.file).catch(() => null);
      if (!st || st.size <= t.offset) continue;
      const fh = await fs.open(t.file, "r");
      try {
        const len = Math.min(st.size - t.offset, 8 * 1024 * 1024);
        const buf = Buffer.alloc(len);
        await fh.read(buf, 0, len, t.offset);
        t.offset += len;
        const text = t.partial + buf.toString("utf8");
        const lines = text.split("\n");
        t.partial = lines.pop() ?? "";
        for (const raw of lines) {
          if (!raw.trim()) continue;
          let line: any;
          try {
            line = JSON.parse(raw);
          } catch {
            continue;
          }
          const changed = t.state.source === "Codex" ? applyCodexLine(t.state, line, !!opts.shareThinking) : applyClaudeLine(t.state, line, !!opts.shareThinking);
          if (t.inside === null && t.state.cwd) t.inside = within(await fs.realpath(t.state.cwd).catch(() => t.state.cwd!), realRoot);
          if (changed) t.dirty = true;
        }
      } finally {
        await fh.close();
      }
    }
  };

  const flush = async () => {
    for (const t of tails.values()) {
      if (!t.dirty || !t.inside) continue;
      t.dirty = false;
      const body = {
        repo,
        source: t.state.source,
        session: t.state.session,
        title: t.state.title,
        plan: t.state.plan,
        note: scrub(t.state.note, 1500),
        thinking: opts.shareThinking ? scrub(t.state.thinking, 8000) : null,
      };
      const key = JSON.stringify(body);
      if (lastSent.get(t.file) === key) continue;
      try {
        await client.call("progress", body);
        lastSent.set(t.file, key);
        const done = t.state.plan.filter((p) => p.status === "completed").length;
        const now = t.state.plan.find((p) => p.status === "in_progress")?.step;
        log(`↑ ${t.state.source} ${t.state.session.slice(0, 8)}: ${t.state.plan.length ? `${done}/${t.state.plan.length} steps` : "no plan yet"}${now ? ` · ${now}` : ""}`);
      } catch (err) {
        t.dirty = true;
        log(`! could not share ${t.state.source} progress: ${(err as Error).message}`);
      }
    }
  };

  await scan();
  await flush();
  if (opts.once) return;
  log("Watching. Leave this running while your agents work; Ctrl+C to stop.");
  for (;;) {
    await new Promise((r) => setTimeout(r, opts.intervalMs ?? 2000));
    await scan();
    await flush();
  }
}

// ── Chat and board ─────────────────────────────────────────────────────

export async function chat(args: string[], repoFlag?: string): Promise<void> {
  const client = await api();
  const { repo, workspace } = await resolveRepo(client, process.cwd(), repoFlag);
  const text = args.join(" ").trim();
  if (text) {
    await client.call("channel.post", { repo, text, via: "CLI" });
    console.log(`✓ posted to ${workspace}/${repo}`);
    return;
  }
  const { messages } = await client.call("channel.read", { repo });
  if (!messages.length) console.log(`No messages in ${workspace}/${repo} yet. Post one: tandem chat "hello @Codex"`);
  for (const m of messages.slice(-30)) {
    const at = new Date(m.created_at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
    console.log(`${m.mentions_me ? "→" : " "} ${at}  ${m.author}${m.via ? ` (${m.via})` : ""}: ${m.body}`);
  }
}

export async function board(repoFlag?: string): Promise<void> {
  const client = await api();
  const { repo, workspace } = await resolveRepo(client, process.cwd(), repoFlag);
  const { board: items, pending_plans: plans } = await client.call("board", { repo });
  const mark = { todo: "[ ]", doing: "[~]", done: "[x]", blocked: "[!]" } as Record<string, string>;
  const print = (nodes: any[], depth: number) => {
    for (const n of nodes) {
      console.log(`${"  ".repeat(depth)}${n.kind === "task" ? mark[n.status] : n.kind === "phase" ? "■" : "▸"} ${n.title}${n.note ? `  — ${n.note}` : ""}`);
      print(n.children ?? [], depth + 1);
    }
  };
  console.log(`Board for ${workspace}/${repo}`);
  if (!items.length) console.log("  (empty: agents propose plans with the tandem_plan_propose MCP tool)");
  print(items, 1);
  for (const p of plans) console.log(`  ? proposed plan "${p.title}" by ${p.proposed_by}: review it on the web Board tab`);
}
