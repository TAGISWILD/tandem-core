/**
 * `tandem run`: puts this machine on call for a repository. When a plan is
 * accepted on the Tandem board, it claims the plan (only one machine gets
 * it), starts a local agent on it in this clone, and reports back when the
 * agent exits. The agent ticks tasks itself over Tandem's MCP tools.
 *
 *   claude  ->  claude -p <prompt> --permission-mode acceptEdits, with Tandem's
 *               MCP tools and local git add/commit pre-approved (headless
 *               Claude can't ask, so anything else it needs must be allowed
 *               in its own settings)
 *   codex   ->  codex exec --full-auto <prompt>
 *   --cmd   ->  your own command; {prompt} is replaced, else it's appended
 */

import os from "node:os";
import { spawn, execFile } from "node:child_process";
import { api, resolveRepo, type Api } from "./watch.ts";

export interface RunOptions {
  repo?: string;
  agent?: "claude" | "codex";
  cmd?: string;
  only?: string; // only plans proposed by this agent/person name
  once?: boolean;
  dryRun?: boolean;
  allow?: string[]; // extra tools headless Claude may use, e.g. "Bash(npm test:*)"
  intervalMs?: number;
  log?: (line: string) => void;
}

interface ReadyPlan {
  id: string;
  title: string;
  summary: string | null;
  proposed_by: string;
  items: { id: string; kind: string; title: string; status: string; parent: string | null }[];
}

const has = (bin: string) =>
  new Promise<boolean>((r) => execFile(process.platform === "win32" ? "where" : "which", [bin], (err) => r(!err)));

/** Which local agent runs a plan: forced, matched to who proposed it, or whatever is installed. */
export async function pickAgent(plan: { proposed_by: string }, forced?: string, available: (b: string) => Promise<boolean> = has): Promise<"claude" | "codex" | null> {
  if (forced === "claude" || forced === "codex") return forced;
  const byName = /codex/i.test(plan.proposed_by) ? "codex" : /claude/i.test(plan.proposed_by) ? "claude" : null;
  if (byName && (await available(byName))) return byName;
  for (const b of ["claude", "codex"] as const) if (await available(b)) return b;
  return null;
}

export function buildPrompt(repo: string, plan: ReadyPlan): string {
  const tasks = plan.items
    .filter((i) => i.kind === "task" && i.status !== "done")
    .map((i) => `- [${i.id}] ${i.parent ? `${i.parent} › ` : ""}${i.title}`)
    .join("\n");
  return [
    `The plan "${plan.title}" for the Tandem repository "${repo}" was accepted on the Tandem board. Work through it now, in this directory.`,
    plan.summary ? `\nSummary: ${plan.summary}` : "",
    `\nOpen tasks (board item ids in brackets), in order:\n${tasks || "- (no open tasks; check tandem_board_get)"}`,
    `\nUse the Tandem MCP tools as you go:`,
    `- tandem_board_tick with each item id: "doing" when you start a task, "done" with a one-line note when it's finished, "blocked" with the reason if you're stuck.`,
    `- tandem_progress_share (repo "${repo}") whenever your step list changes.`,
    `- tandem_channel_read (repo "${repo}") before each task for questions from the team; answer or report with tandem_channel_post.`,
    `Commit your work in small steps with clear messages. When every task is done or blocked, post a short summary to the channel and stop.`,
  ].join("\n");
}

/** What headless Claude may do without asking: report to Tandem and commit locally. */
export const CLAUDE_ALLOWED = ["mcp__tandem", "Bash(git status:*)", "Bash(git diff:*)", "Bash(git add:*)", "Bash(git commit:*)", "Bash(git log:*)"];

export function commandFor(agent: "claude" | "codex" | null, cmd: string | undefined, prompt: string, allow: string[] = []): { bin: string; args: string[]; label: string } | null {
  if (cmd) {
    const parts = cmd.match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g)?.map((p) => p.replace(/^["']|["']$/g, "")) ?? [];
    const withPrompt = parts.includes("{prompt}") ? parts.map((p) => (p === "{prompt}" ? prompt : p)) : [...parts, prompt];
    return { bin: withPrompt[0], args: withPrompt.slice(1), label: parts[0] };
  }
  if (agent === "claude") {
    return {
      bin: "claude",
      args: ["-p", prompt, "--permission-mode", "acceptEdits", "--allowedTools", [...CLAUDE_ALLOWED, ...allow].join(" ")],
      label: "Claude Code",
    };
  }
  if (agent === "codex") return { bin: "codex", args: ["exec", "--full-auto", prompt], label: "Codex" };
  return null;
}

function runChild(bin: string, args: string[], cwd: string): Promise<number> {
  return new Promise((resolve) => {
    const child = spawn(bin, args, { cwd, stdio: ["ignore", "inherit", "inherit"], shell: process.platform === "win32" });
    child.on("error", () => resolve(127));
    child.on("exit", (code) => resolve(code ?? 1));
  });
}

async function say(client: Api, repo: string, text: string): Promise<void> {
  await client.call("channel.post", { repo, text, via: "tandem run" }).catch(() => {});
}

/** Current status of the plan's tasks, by id. */
async function taskStates(client: Api, repo: string, plan: ReadyPlan): Promise<Map<string, string>> {
  const ids = new Set(plan.items.filter((i) => i.kind === "task").map((i) => i.id));
  const { board } = await client.call("board", { repo });
  const out = new Map<string, string>();
  const walk = (nodes: { id: string; status: string; children?: unknown[] }[]) => {
    for (const n of nodes) {
      if (ids.has(n.id)) out.set(n.id, n.status);
      walk((n.children ?? []) as typeof nodes);
    }
  };
  walk(board);
  return out;
}

export async function run(opts: RunOptions = {}): Promise<void> {
  const log = opts.log ?? ((l: string) => console.log(l));
  const client = await api();
  const { repo, root, workspace } = await resolveRepo(client, process.cwd(), opts.repo);
  const host = os.hostname().replace(/\.local$/, "");
  log(`On call for ${workspace}/${repo} (${root}). Accepted plans start ${opts.cmd ? `\`${opts.cmd}\`` : opts.agent ? opts.agent : "Claude Code or Codex"} here.`);

  for (;;) {
    const { plans } = (await client.call("plans.ready", { repo }).catch((err) => {
      log(`! ${(err as Error).message}`);
      return { plans: [] };
    })) as { plans: ReadyPlan[] };

    for (const plan of plans) {
      if (opts.only && plan.proposed_by.toLowerCase() !== opts.only.toLowerCase()) continue;
      const agent = opts.cmd ? null : await pickAgent(plan, opts.agent);
      const prompt = buildPrompt(repo, plan);
      const command = commandFor(agent, opts.cmd, prompt, opts.allow);
      if (!command) {
        log(`! "${plan.title}" is ready, but neither claude nor codex is installed here. Pass --cmd "<your agent command>".`);
        continue;
      }
      if (opts.dryRun) {
        log(`Would start ${command.label} for "${plan.title}":\n  ${command.bin} ${command.args.map((a) => (a === prompt ? "<prompt>" : a)).join(" ")}\n\n${prompt}\n`);
        continue;
      }
      const runner = `${command.label} on ${host}`;
      const { claimed } = await client.call("plan.claim", { plan_id: plan.id, runner });
      if (!claimed) continue; // another machine got it first
      log(`▶ "${plan.title}" accepted. Starting ${runner}…`);
      await say(client, repo, `Starting the plan "${plan.title}" with ${runner}.`);

      let stopped = false;
      const onSigint = () => {
        stopped = true;
      };
      process.once("SIGINT", onSigint);
      const code = await runChild(command.bin, command.args, root);
      process.removeListener("SIGINT", onSigint);

      // An agent that exits cleanly without touching the board didn't do the plan.
      const after = await taskStates(client, repo, plan).catch(() => null);
      const before = new Map(plan.items.filter((i) => i.kind === "task").map((i) => [i.id, i.status]));
      const moved = after ? [...after].filter(([id, st]) => before.get(id) !== st).length : null;
      const done = after ? [...after.values()].filter((st) => st === "done").length : null;
      const ok = code === 0 && !stopped && moved !== 0;
      const note = stopped
        ? "stopped from the terminal"
        : code === 127
          ? `could not start ${command.bin}`
          : code !== 0
            ? `agent exited with code ${code}`
            : moved === 0
              ? "the agent ended without ticking any task; check its output, usually a permission it couldn't get"
              : `agent finished: ${done} of ${after!.size} tasks done`;
      await client.call("plan.run", { plan_id: plan.id, status: ok ? "finished" : "failed", note }).catch(() => {});
      await say(client, repo, `${ok ? "Finished" : "Stopped"} the plan "${plan.title}" (${note}).`);
      log(`${ok ? "✓" : "✗"} "${plan.title}": ${note}`);
      if (stopped) process.exit(130);
    }

    if (opts.once) return;
    await new Promise((r) => setTimeout(r, opts.intervalMs ?? 3000));
  }
}
