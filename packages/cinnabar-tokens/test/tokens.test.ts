import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { contrast, hexToOklch, publicTokens, renderCss } from "../src/index.ts";

const byPath = Object.fromEntries(publicTokens().map((t) => [t.path, t]));

test("native palette is primary and verbatim (D1)", () => {
  assert.equal(byPath["color.accent"].value, "#F2542D");
  assert.equal(byPath["color.bg"].value, "#0B0B0D");
  assert.equal(byPath["color.surface"].value, "#16161A");
  assert.equal(byPath["color.paper"].value, "#F7F7F5");
  assert.deepEqual(byPath["font.sans"].value, ["Parkinsans", "system-ui", "sans-serif"]);
  assert.deepEqual(byPath["font.mono"].value, ["JetBrains Mono", "ui-monospace", "monospace"]);
});

test("sand/rausch aliases stay internal", () => {
  assert.ok(publicTokens().every((t) => !t.path.startsWith("alias.")));
  assert.doesNotMatch(renderCss(), /sand|rausch/);
});

test("references resolve", () => {
  assert.deepEqual(byPath["text.mono"].value, { fontSize: "13px", fontWeight: 400, fontFamily: ["JetBrains Mono", "ui-monospace", "monospace"] });
});

test("OKLCH is computed from the published hex", () => {
  assert.equal(hexToOklch("#FFFFFF"), "oklch(1.000 0.000 0.0)");
  assert.equal(hexToOklch("#000000"), "oklch(0.000 0.000 0.0)");
  assert.equal(byPath["color.accent"].oklch, "oklch(0.656 0.201 34.8)");
  assert.equal(byPath["color.bg"].oklch, "oklch(0.151 0.004 285.9)");
});

test("text pairings meet WCAG 2.2 AA (4.5:1)", () => {
  const v = (p: string) => String(byPath[p].value);
  const pairs: [string, string][] = [
    ["color.text", "color.bg"],
    ["color.text", "color.surface"],
    ["color.text-muted", "color.bg"],
    ["color.text-muted", "color.surface"],
    ["color.accent-text-light", "color.paper"],
    ["color.bg", "color.accent"], // primary button label
  ];
  for (const [fg, bg] of pairs) {
    const ratio = contrast(v(fg), v(bg));
    assert.ok(ratio >= 4.5, `${fg} on ${bg} is ${ratio.toFixed(2)}:1`);
  }
});

test("proposed (non-published) values are labelled", () => {
  assert.match(byPath["ease.standard"].source ?? "", /proposed/);
  assert.equal(byPath["color.accent"].source, undefined);
});

test("tokens.css is up to date with tokens.json", () => {
  assert.equal(readFileSync(new URL("../tokens.css", import.meta.url), "utf8"), renderCss());
});
