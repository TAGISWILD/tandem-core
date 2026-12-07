import { test } from "node:test";
import assert from "node:assert/strict";
import { applyClaudeLine, applyCodexLine, scrub, type SessionState } from "../watch.ts";

const fresh = (source: SessionState["source"]): SessionState => ({ source, session: "s", cwd: null, plan: [], note: null, thinking: null, title: null });
const assistant = (...content: unknown[]) => ({ type: "assistant", cwd: "/repo", message: { content } });

test("Claude Code: TodoWrite becomes the plan, text the note, cwd is learned", () => {
  const s = fresh("Claude Code");
  applyClaudeLine(s, assistant({ type: "tool_use", name: "TodoWrite", input: { todos: [{ content: "Read code", status: "completed" }, { content: "Add scoring", status: "in_progress" }] } }), false);
  applyClaudeLine(s, assistant({ type: "text", text: "Scoring works; adding tests." }), false);
  assert.deepEqual(s.plan, [{ step: "Read code", status: "completed" }, { step: "Add scoring", status: "in_progress" }]);
  assert.equal(s.note, "Scoring works; adding tests.");
  assert.equal(s.cwd, "/repo");
});

test("Claude Code: update_plan items, then {advance} moves the current step", () => {
  const s = fresh("Claude Code");
  applyClaudeLine(s, assistant({ type: "tool_use", name: "mcp__ccd_turn__update_plan", input: { items: [{ content: "A", status: "in_progress" }, { content: "B", status: "pending" }] } }), false);
  applyClaudeLine(s, assistant({ type: "tool_use", name: "mcp__ccd_turn__update_plan", input: { advance: true } }), false);
  assert.deepEqual(s.plan.map((p) => p.status), ["completed", "in_progress"]);
});

test("Claude Code: thinking is kept only when sharing is on", () => {
  const off = fresh("Claude Code");
  applyClaudeLine(off, assistant({ type: "thinking", thinking: "consider X" }), false);
  assert.equal(off.thinking, null);
  const on = fresh("Claude Code");
  applyClaudeLine(on, assistant({ type: "thinking", thinking: "consider X" }), true);
  assert.equal(on.thinking, "consider X");
});

test("Codex: session_meta gives cwd, update_plan the plan, assistant output the note", () => {
  const s = fresh("Codex");
  applyCodexLine(s, { type: "session_meta", payload: { cwd: "/repo" } }, false);
  applyCodexLine(s, { type: "response_item", payload: { type: "function_call", name: "update_plan", arguments: JSON.stringify({ plan: [{ step: "Schema", status: "in_progress" }] }) } }, false);
  applyCodexLine(s, { type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "Adding the schema." }] } }, false);
  applyCodexLine(s, { type: "response_item", payload: { type: "reasoning", summary: [], encrypted_content: "gAAA" } }, true);
  assert.equal(s.cwd, "/repo");
  assert.deepEqual(s.plan, [{ step: "Schema", status: "in_progress" }]);
  assert.equal(s.note, "Adding the schema.");
  assert.equal(s.thinking, null, "encrypted reasoning is never sent");
});

test("prompts and tool results are ignored", () => {
  const s = fresh("Claude Code");
  assert.equal(applyClaudeLine(s, { type: "user", message: { content: "my password is hunter2" } }, true), false);
  assert.equal(s.note, null);
});

test("secrets are scrubbed from notes", () => {
  const out = scrub("token tdm_cli_abcdefghijklmnopqrstuvwxyz123 and ghp_abcdefghijklmnopqrstuvwxyz1234 password=hunter2", 500)!;
  assert.doesNotMatch(out, /tdm_cli_abc|ghp_abc|hunter2/);
  assert.match(out, /\[redacted\]/);
});
