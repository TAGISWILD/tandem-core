import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { publicTokens } from "@tandem/cinnabar-tokens";
import { buildRegistry, renderRegistry } from "../src/build.ts";

const { components } = buildRegistry();
const get = (name: string) => components.find((c) => c.name === name)!;

test("registry covers exactly the 9 core primitives", () => {
  assert.deepEqual(
    components.map((c) => c.name),
    ["button", "card", "search-pill", "chip", "badge", "input", "avatar", "select", "empty-state"],
  );
});

test("blueprints come from the AST", () => {
  const button = get("button");
  assert.equal(button.props.interface, "ButtonProps");
  assert.deepEqual(button.props.extends, ["ButtonHTMLAttributes<HTMLButtonElement>"]);
  assert.deepEqual(get("card").props.extends, ['Omit<HTMLAttributes<HTMLElement>, "title">']);
  const variant = button.props.members.find((m) => m.name === "variant")!;
  assert.equal(variant.type, '"primary" | "secondary" | "ghost" | "danger"');
  assert.equal(variant.default, '"primary"');
  assert.match(variant.doc ?? "", /single main action/);
  assert.equal(button.tree[0].tag, "button");
  assert.equal(button.tree[0].className, "cn-button");

  const input = get("input");
  assert.ok(input.props.members.find((m) => m.name === "label" && !m.optional), "label is required");
  assert.deepEqual(input.tree[0].children.map((c) => c.tag), ["span", "span", "span"]);
  assert.equal(get("search-pill").tree[0].tag, "form");
});

test("every component's CSS uses only real public tokens", () => {
  const known = new Set(publicTokens().flatMap((t) => (t.type === "typography" ? [`${t.cssVar}-size`, `${t.cssVar}-weight`] : [t.cssVar])));
  for (const c of components) {
    assert.ok(c.tokens.length > 0, `${c.name} uses tokens`);
    for (const t of c.tokens) assert.ok(known.has(t), `${c.name} references unknown token ${t}`);
    assert.doesNotMatch(c.css, /#[0-9a-f]{3,8}\b|rgba?\(|hsla?\(/i, `${c.name} CSS has a literal color`);
  }
});

test("every class the components render has CSS", () => {
  const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");
  for (const c of components) {
    for (const cls of c.classNames) assert.ok(css.includes(`.${cls}`), `${c.name}: .${cls} has no CSS`);
  }
});

test("registry.json is up to date", () => {
  assert.equal(readFileSync(new URL("../registry.json", import.meta.url), "utf8"), renderRegistry());
});
