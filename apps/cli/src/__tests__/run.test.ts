import { test } from "node:test";
import assert from "node:assert/strict";
import { buildPrompt, commandFor, pickAgent } from "../run.ts";

const plan = {
  id: "p1",
  title: "Habit tracker",
  summary: "Four phases",
  proposed_by: "claude",
  items: [
    { id: "a", kind: "phase", title: "Foundation", status: "todo", parent: null },
    { id: "b", kind: "task", title: "Storage wrapper", status: "todo", parent: "Foundation" },
    { id: "c", kind: "task", title: "Done already", status: "done", parent: "Foundation" },
  ],
};

test("the prompt lists open tasks with their ids and how to tick them", () => {
  const p = buildPrompt("test-one", plan);
  assert.match(p, /\[b\] Foundation › Storage wrapper/);
  assert.doesNotMatch(p, /Done already/);
  assert.match(p, /tandem_board_tick/);
  assert.match(p, /repo "test-one"/);
});

test("the agent follows whoever proposed the plan, if installed", async () => {
  assert.equal(await pickAgent({ proposed_by: "Codex" }, undefined, async () => true), "codex");
  assert.equal(await pickAgent({ proposed_by: "claude" }, undefined, async () => true), "claude");
  assert.equal(await pickAgent({ proposed_by: "Codex" }, undefined, async (b) => b === "claude"), "claude", "falls back to what's installed");
  assert.equal(await pickAgent({ proposed_by: "Atharva" }, "codex", async () => false), "codex", "--agent wins");
  assert.equal(await pickAgent({ proposed_by: "x" }, undefined, async () => false), null);
});

test("commands for each agent, and --cmd with or without {prompt}", () => {
  const claude = commandFor("claude", undefined, "P")!.args;
  assert.deepEqual(claude.slice(0, 4), ["-p", "P", "--permission-mode", "acceptEdits"]);
  assert.equal(claude[4], "--allowedTools");
  assert.match(claude[5], /^mcp__tandem /, "Tandem's MCP tools are pre-approved");
  assert.match(claude[5], /Bash\(git commit:\*\)/);
  assert.match(claude[5], /Bash\(git push:\*\)/, "pushes are allowed: the server only accepts the agent's staging branch");
  assert.deepEqual(commandFor("codex", undefined, "P")!.args, ["exec", "-s", "workspace-write", "-c", "sandbox_workspace_write.network_access=true", "P"]);
  assert.match(commandFor("claude", undefined, "P", ["Bash(npm test:*)"])!.args[5], /Bash\(npm test:\*\)$/, "--allow adds tools");
  assert.deepEqual(commandFor(null, 'gemini --yolo -p {prompt}', "P"), { bin: "gemini", args: ["--yolo", "-p", "P"], label: "gemini" });
  assert.deepEqual(commandFor(null, "my-agent --fast", "P")!.args, ["--fast", "P"]);
});

import { binForAgent, mentionPrompt } from "../run.ts";

test("mentions map to the local agent by name and ask it to reply as itself", () => {
  assert.equal(binForAgent("Claude"), "claude");
  assert.equal(binForAgent("codex-reviewer"), "codex");
  assert.equal(binForAgent("Gemini"), null);
  const p = mentionPrompt("test-one", { agent_name: "Codex", author: "Atharva Chauhan", body: "@Codex review the storage module" });
  assert.match(p, /You are Codex/);
  assert.match(p, /review the storage module/);
  assert.match(p, /starting with @AtharvaChauhan/);
  assert.match(mentionPrompt("r", { agent_name: "Codex", author: "Atharva Chauhan", author_handle: "tagiswild", body: "x" }), /starting with @tagiswild/);
  assert.match(p, /tandem_channel_post/);
});

import { gitEnvFor, pushInstructions, CLAUDE_ALLOWED } from "../run.ts";

test("the agent pushes as itself, to its staging branch only", () => {
  const env = gitEnvFor("https://tandem-git-staging.ethiccode.in/git/tagiswild/test-one.git", { token: "tdm_agent_x", token_id: "t", agent_id: "a1" });
  assert.equal(env.GIT_CONFIG_KEY_0, "http.https://tandem-git-staging.ethiccode.in/.extraHeader");
  assert.equal(env.GIT_CONFIG_VALUE_0, "Authorization: Bearer tdm_agent_x");
  assert.equal(env.GIT_TERMINAL_PROMPT, "0");
  assert.deepEqual(gitEnvFor(null, null), { GIT_TERMINAL_PROMPT: "0" });
  assert.match(pushInstructions("a1", "habit-tracker"), /git push origin HEAD:refs\/tandem\/agents\/a1\/habit-tracker/);
  assert.match(pushInstructions("a1", "x"), /never push to main/);
  assert.ok(CLAUDE_ALLOWED.includes("Bash(git push:*)") && CLAUDE_ALLOWED.includes("Bash(git checkout:*)"));
});
