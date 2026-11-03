/**
 * `tandem run`: puts this machine on call for a repository. When a plan is
 * accepted on the Tandem board, it claims the plan (only one machine gets
 * it), starts a local agent on it in this clone, and reports back when the
 * agent exits. The agent ticks tasks itself over Tandem's MCP tools.
 *
 * It also answers the channel: when someone @mentions an agent this machine
 * can run (a Tandem agent named like "Claude" or "Codex"), it starts that
 * agent to read the thread and reply as itself. When anyone @mentions you,
 * it prints the message and shows a desktop notification.
 *
 *   claude  ->  claude -p <prompt> --permission-mode acceptEdits, with Tandem's
 *               MCP tools and local git add/commit pre-approved (headless
 *               Claude can't ask, so anything else it needs must be allowed
 *               in its own settings)
 *   codex   ->  codex exec -s workspace-write <prompt>  (edits inside this clone only)
 *   --cmd   ->  your own command; {prompt} is replaced, else it's appended
 */

import os from "node:os";
import { spawn, execFile } from "node:child_process";
import { api, resolveRepo, startHeartbeat, type Api } from "./watch.ts";

export interface RunOptions {
  repo?: string;
  agent?: "claude" | "codex";
  cmd?: string;
  only?: string; // only plans proposed by this agent/person name
  once?: boolean;
  dryRun?: boolean;
  allow?: string[]; // extra tools headless Claude may use, e.g. "Bash(npm test:*)"
  intervalMs?: number;
  mentions?: boolean; // answer @mentions of local agents (default on)
  log?: (line: string) => void;
}

interface ReadyPlan {
  id: string;
  title: string;
  summary: string | null;
  proposed_by: string;
  proposer_kind?: string;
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

export function buildPrompt(repo: string, plan: ReadyPlan, agentId: string | null = null): string {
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
    pushInstructions(agentId, slugify(plan.title)),
    `When every task is done or blocked, post a short summary to the channel and stop.`,
  ].join("\n");
}

/**
 * What headless Claude may do without asking: report to Tandem, and use git.
 * Pushing is safe to allow: with the agent's own token, Tandem only accepts
 * pushes to refs/tandem/agents/<agent id>/* (never main), and every one goes
 * through the merge queue.
 */
export const CLAUDE_ALLOWED = [
  "mcp__tandem",
  ...["status", "diff", "log", "show", "add", "rm", "mv", "restore", "commit", "switch", "checkout", "branch", "fetch", "push"].map((c) => `Bash(git ${c}:*)`),
];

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
  if (agent === "codex") {
    // workspace-write keeps edits inside this clone; network is needed for git push and MCP.
    return { bin: "codex", args: ["exec", "-s", "workspace-write", "-c", "sandbox_workspace_write.network_access=true", prompt], label: "Codex" };
  }
  return null;
}

export interface AgentSession {
  token: string;
  token_id: string;
  agent_id: string;
}

/** Git settings so the agent's pushes to the Tandem remote authenticate as the agent itself. */
export function gitEnvFor(remote: string | null, session: AgentSession | null): Record<string, string> {
  if (!remote || !session) return { GIT_TERMINAL_PROMPT: "0" };
  const origin = new URL(remote).origin;
  return {
    GIT_TERMINAL_PROMPT: "0",
    GIT_CONFIG_COUNT: "2",
    GIT_CONFIG_KEY_0: `http.${origin}/.extraHeader`,
    GIT_CONFIG_VALUE_0: `Authorization: Bearer ${session.token}`,
    GIT_CONFIG_KEY_1: `credential.${origin}.helper`,
    GIT_CONFIG_VALUE_1: "",
    TANDEM_AGENT_ID: session.agent_id,
  };
}

export function pushInstructions(agentId: string | null, slug: string): string {
  return agentId
    ? `When a piece of work is done, commit it and push it to your staging branch: \`git push origin HEAD:refs/tandem/agents/${agentId}/${slug}\`. That is the only push Tandem accepts from you (never push to main); the merge queue checks it and merges it into main. Pushing again to the same branch updates it.`
    : "Commit your work in small steps with clear messages. You have no push access in this run.";
}

const slugify = (t: string) => t.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "work";

function runChild(bin: string, args: string[], cwd: string, env: Record<string, string> = {}): Promise<number> {
  return new Promise((resolve) => {
    const child = spawn(bin, args, { cwd, env: { ...process.env, ...env }, stdio: ["ignore", "inherit", "inherit"], shell: process.platform === "win32" });
    child.on("error", () => resolve(127));
    child.on("exit", (code) => resolve(code ?? 1));
  });
}

/** Which local agent answers for a Tandem agent, by its name. */
export function binForAgent(name: string): "claude" | "codex" | null {
  return /claude/i.test(name) ? "claude" : /codex/i.test(name) ? "codex" : null;
}

export function mentionPrompt(repo: string, m: { agent_name: string; author: string; author_handle?: string; body: string }, agentId: string | null = null): string {
  return [
    `You are ${m.agent_name}, an agent in the Tandem repository "${repo}". ${m.author} mentioned you in the repo channel:`,
    `
"${m.body}"
`,
    `Read the recent channel (tandem_channel_read, repo "${repo}") and the board (tandem_board_get) for context.`,
    `If you're asked to do something in this repository, do it, ticking any board tasks you work on with tandem_board_tick.`,
    pushInstructions(agentId, "channel"),
    `Reply in the channel with tandem_channel_post, starting with @${m.author_handle ?? m.author.replace(/\s+/g, "")}. If you need a person's decision, @mention them by name and stop; they are notified.`,
  ].join("\n");
}

/** A short-lived token for one of your agents; null if you don't own one by that name. */
async function startSession(client: Api, agentName: string | null, host: string): Promise<AgentSession | null> {
  if (!agentName) return null;
  return client.call("agent.session", { agent: agentName, label: `tandem run on ${host}` }).catch(() => null);
}

function endSession(client: Api, s: AgentSession | null): Promise<unknown> {
  return s ? client.call("agent.session_end", { token_id: s.token_id }).catch(() => {}) : Promise.resolve();
}

function notify(title: string, body: string): void {
  if (process.platform === "darwin") {
    const esc = (t: string) => t.replace(/[\\"]/g, "\\$&").slice(0, 200);
    execFile("osascript", ["-e", `display notification "${esc(body)}" with title "${esc(title)}" sound name "Glass"`], () => {});
  } else if (process.platform === "linux") {
    execFile("notify-send", [title, body.slice(0, 200)], () => {});
  }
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
  const { repo, root, workspace, remote } = await resolveRepo(client, process.cwd(), opts.repo);
  const host = os.hostname().replace(/\.local$/, "");
  log(`On call for ${workspace}/${repo} (${root}). Accepted plans start ${opts.cmd ? `\`${opts.cmd}\`` : opts.agent ? opts.agent : "Claude Code or Codex"} here.`);
  const { agents = [] } = (await client.call("whoami", {}).catch(() => ({}))) as { agents?: string[] };
  const answering = agents.filter((a) => binForAgent(a));
  if (opts.mentions !== false && answering.length) log(`Answering @mentions of ${answering.join(", ")} in the channel. You get a notification when someone mentions you.`);
  let lastInbox = 0;
  let busy: string | null = null;
  if (!opts.once && !opts.dryRun) await startHeartbeat(client, repo, "run", () => busy);

  for (;;) {
    const { plans } = (await client.call("plans.ready", { repo }).catch((err) => {
      log(`! ${(err as Error).message}`);
      return { plans: [] };
    })) as { plans: ReadyPlan[] };

    for (const plan of plans) {
      if (opts.only && plan.proposed_by.toLowerCase() !== opts.only.toLowerCase()) continue;
      const agent = opts.cmd ? null : await pickAgent(plan, opts.agent);
      // Which Tandem agent does the work: the proposer if it's one of yours, else your agent for this tool.
      const agentName =
        plan.proposer_kind === "agent" && agents.some((a) => a.toLowerCase() === plan.proposed_by.toLowerCase())
          ? plan.proposed_by
          : (agents.find((a) => binForAgent(a) === (agent ?? binForAgent(plan.proposed_by))) ?? null);
      const session = opts.dryRun ? null : await startSession(client, agentName, host);
      const prompt = buildPrompt(repo, plan, session?.agent_id ?? (opts.dryRun && agentName ? "<agent id>" : null));
      const command = commandFor(agent, opts.cmd, prompt, opts.allow);
      if (!command) {
        await endSession(client, session);
        log(`! "${plan.title}" is ready, but neither claude nor codex is installed here. Pass --cmd "<your agent command>".`);
        continue;
      }
      if (opts.dryRun) {
        log(`Would start ${command.label} for "${plan.title}":\n  ${command.bin} ${command.args.map((a) => (a === prompt ? "<prompt>" : a)).join(" ")}\n\n${prompt}\n`);
        continue;
      }
      const runner = `${command.label} on ${host}`;
      const { claimed } = await client.call("plan.claim", { plan_id: plan.id, runner });
      if (!claimed) {
        await endSession(client, session);
        continue; // another machine got it first
      }
      log(`▶ "${plan.title}" accepted. Starting ${runner}${session ? ` as ${agentName}` : ""}…`);
      if (!session) log(`  (no agent of yours named like ${command.label} in this workspace, so it can commit but not push)`);
      busy = `running "${plan.title}" with ${command.label}`;

      let stopped = false;
      const onSigint = () => {
        stopped = true;
      };
      process.once("SIGINT", onSigint);
      const code = await runChild(command.bin, command.args, root, gitEnvFor(remote, session));
      process.removeListener("SIGINT", onSigint);
      await endSession(client, session);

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
      busy = null;
      await client.call("plan.run", { plan_id: plan.id, status: ok ? "finished" : "failed", note }).catch(() => {});
      log(`${ok ? "✓" : "✗"} "${plan.title}": ${note}`);
      if (stopped) process.exit(130);
    }

    // People: alert on new messages that mention whoever is signed in here.
    const inbox = await client.call("inbox", { after_id: lastInbox }).catch(() => ({ messages: [] }));
    for (const m of inbox.messages as { id: number; repo: string; author: string; body: string }[]) {
      if (lastInbox > 0) {
        log(`🔔 ${m.author} in ${m.repo}: ${m.body}`);
        notify(`${m.author} mentioned you in ${m.repo}`, m.body);
      }
      lastInbox = Math.max(lastInbox, m.id);
    }
    if (lastInbox === 0) lastInbox = 1; // first pass only sets the watermark

    // Agents: wake a local agent when someone mentions it.
    if (opts.mentions !== false && !opts.dryRun) {
      const runnable = agents.filter((a) => (opts.agent ? binForAgent(a) === opts.agent : binForAgent(a)));
      const { mentions } = runnable.length
        ? await client.call("mentions.pending", { repo, agents: runnable }).catch(() => ({ mentions: [] }))
        : { mentions: [] };
      for (const m of mentions as { message_id: number; agent_id: string; agent_name: string; author: string; author_handle: string; body: string }[]) {
        const bin = binForAgent(m.agent_name);
        if (!opts.cmd && (!bin || !(await has(bin)))) continue;
        const probe = commandFor(bin, opts.cmd, "", opts.allow);
        if (!probe) continue;
        const runner = `${probe.label} on ${host}`;
        const { claimed } = await client.call("mention.claim", { message_id: m.message_id, agent_id: m.agent_id, runner });
        if (!claimed) continue;
        const session = await startSession(client, m.agent_name, host);
        const command = commandFor(bin, opts.cmd, mentionPrompt(repo, m, session?.agent_id ?? null), opts.allow)!;
        log(`💬 ${m.author} mentioned ${m.agent_name}: "${m.body.slice(0, 80)}". Starting ${runner} to reply…`);
        busy = `${m.agent_name} answering ${m.author}`;
        const code = await runChild(command.bin, command.args, root, gitEnvFor(remote, session));
        await endSession(client, session);
        busy = null;
        log(`${code === 0 ? "✓" : "✗"} ${m.agent_name} ${code === 0 ? "replied" : `exited with code ${code}`}`);
      }
    }

    if (opts.once) return;
    await new Promise((r) => setTimeout(r, opts.intervalMs ?? 3000));
  }
}
