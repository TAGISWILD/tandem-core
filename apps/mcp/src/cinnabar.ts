// Cinnabar design-system registry for MCP (PLAN.md §3.1). Tokens come from
// @tandem/cinnabar-tokens (tokens.json, the source of truth). Component
// blueprints come from @tandem/cinnabar-ui's generated registry.json. The
// internal sand/rausch aliases are never exposed (D1).

import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { publicTokens, type Token } from "@tandem/cinnabar-tokens";

const require = createRequire(import.meta.url);

export const COMPONENT_NAMES = [
  "button",
  "card",
  "search-pill",
  "chip",
  "badge",
  "input",
  "avatar",
  "select",
  "empty-state",
] as const;
export type ComponentName = (typeof COMPONENT_NAMES)[number];

export const TOKEN_GROUPS = ["color", "status", "dataviz", "font", "text", "space", "radius", "dur", "ease", "size"] as const;

interface Blueprint {
  name: string;
  description: string;
  extension?: boolean;
  [key: string]: unknown;
}

let registry: { components: Blueprint[] } | undefined;
function loadRegistry(): { components: Blueprint[] } {
  registry ??= JSON.parse(readFileSync(require.resolve("@tandem/cinnabar-ui/registry.json"), "utf8"));
  return registry!;
}

const brief = (t: Token) => ({
  value: t.value,
  css: t.cssVar,
  ...(t.oklch ? { oklch: t.oklch } : {}),
  ...(t.description ? { description: t.description } : {}),
  ...(t.source ? { source: t.source } : {}),
});

function group(tokens: Token[], prefix: string) {
  return Object.fromEntries(
    tokens.filter((t) => t.path.startsWith(`${prefix}.`)).map((t) => [t.path.slice(prefix.length + 1), brief(t)]),
  );
}

/**
 * The public token set, organised for an agent writing UI. `palette` names
 * Cinnabar's native colors; everything is also listed by CSS variable.
 */
export function designTokens(only?: (typeof TOKEN_GROUPS)[number]) {
  const tokens = publicTokens();
  const at = (path: string) => brief(tokens.find((t) => t.path === path)!);
  const all = {
    source: "ethiccode.in/cinnabar (fetched 2026-11-03); values marked `source: proposed` are Tandem additions",
    usage: "Use the CSS variables (var(--color-accent), ...) or @tandem/cinnabar-ui components. Literal colors, off-scale sizes and other font families fail the compliance gate.",
    palette: {
      sindoor: at("color.accent"),
      obsidian: at("color.bg"),
      graphite: at("color.surface"),
      paper: at("color.paper"),
    },
    color: group(tokens, "color"),
    status: group(tokens, "status"),
    dataviz: group(tokens, "dataviz"),
    typography: { families: group(tokens, "font"), scale: group(tokens, "text") },
    space: group(tokens, "space"),
    radius: group(tokens, "radius"),
    motion: { durations: group(tokens, "dur"), easing: group(tokens, "ease") },
    size: group(tokens, "size"),
  };
  if (!only) return all;
  const key = { font: "typography", text: "typography", dur: "motion", ease: "motion" }[only as string] ?? only;
  return { source: all.source, usage: all.usage, [key]: (all as Record<string, unknown>)[key] };
}

export function componentList() {
  return loadRegistry().components.map((c) => ({ name: c.name, description: c.description, extension: c.extension ?? false }));
}

export function component(name: ComponentName): Blueprint {
  const found = loadRegistry().components.find((c) => c.name === name);
  if (!found) throw new Error(`unknown component ${name}`);
  return found;
}
