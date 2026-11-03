// Cinnabar token model (PLAN.md §3): load tokens.json, resolve {references},
// derive OKLCH, render CSS custom properties. The `alias` group (sand/rausch)
// is internal (D1) and is never part of the public token list.

import { readFileSync } from "node:fs";

export interface Token {
  /** Dotted path, e.g. "color.accent". */
  path: string;
  /** CSS custom property, e.g. "--color-accent". */
  cssVar: string;
  type: string;
  value: unknown;
  description?: string;
  /** OKLCH for colors, computed from the published sRGB hex. */
  oklch?: string;
  /** Where a value comes from when it isn't the published spec. */
  source?: string;
}

type Node = Record<string, unknown>;

export const tokensPath = new URL("../tokens.json", import.meta.url);

export function loadRaw(): Node {
  return JSON.parse(readFileSync(tokensPath, "utf8")) as Node;
}

function isToken(n: unknown): n is Node {
  return typeof n === "object" && n !== null && "$value" in n;
}

function lookup(root: Node, path: string): unknown {
  return path.split(".").reduce<unknown>((n, k) => (n as Node | undefined)?.[k], root);
}

function resolve(root: Node, value: unknown, seen: string[] = []): unknown {
  if (typeof value === "string" && /^\{[^}]+\}$/.test(value)) {
    const ref = value.slice(1, -1);
    if (seen.includes(ref)) throw new Error(`circular token reference: ${[...seen, ref].join(" -> ")}`);
    const target = lookup(root, ref);
    if (!isToken(target)) throw new Error(`unresolved token reference ${value}`);
    return resolve(root, target.$value, [...seen, ref]);
  }
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, resolve(root, v, seen)]));
  }
  return value;
}

/** Every public token, in file order. */
export function publicTokens(root: Node = loadRaw()): Token[] {
  const out: Token[] = [];
  const walk = (node: Node, path: string[]) => {
    for (const [key, child] of Object.entries(node)) {
      if (key.startsWith("$")) continue;
      if (path.length === 0 && key === "alias") continue;
      const p = [...path, key];
      if (isToken(child)) {
        const value = resolve(root, child.$value);
        const ext = (child.$extensions as { tandem?: { source?: string } } | undefined)?.tandem;
        out.push({
          path: p.join("."),
          cssVar: `--${p.join("-")}`,
          type: String(child.$type),
          value,
          description: child.$description as string | undefined,
          oklch: child.$type === "color" ? hexToOklch(String(value)) : undefined,
          source: ext?.source,
        });
      } else if (child && typeof child === "object") {
        walk(child as Node, p);
      }
    }
  };
  walk(root, []);
  return out;
}

// ── Color math (sRGB -> OKLab -> OKLCH, Björn Ottosson) ───────────────

function hexToRgb(hex: string): [number, number, number] {
  const m = /^#([0-9a-f]{6})$/i.exec(hex);
  if (!m) throw new Error(`not a #rrggbb color: ${hex}`);
  const n = parseInt(m[1], 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

const linear = (c: number) => {
  const s = c / 255;
  return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
};

export function hexToOklch(hex: string): string {
  const [r, g, b] = hexToRgb(hex).map(linear);
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  const L = 0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s;
  const A = 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s;
  const B = 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s;
  const C = Math.hypot(A, B);
  let H = (Math.atan2(B, A) * 180) / Math.PI;
  if (H < 0) H += 360;
  const hue = C < 0.0005 ? 0 : H;
  return `oklch(${L.toFixed(3)} ${C.toFixed(3)} ${hue.toFixed(1)})`;
}

/** WCAG 2.x contrast ratio between two #rrggbb colors. */
export function contrast(a: string, b: string): number {
  const lum = (hex: string) => {
    const [r, g, bl] = hexToRgb(hex).map(linear);
    return 0.2126 * r + 0.7152 * g + 0.0722 * bl;
  };
  const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p);
  return (x + 0.05) / (y + 0.05);
}

// ── CSS ────────────────────────────────────────────────────────────────

function cssValue(t: Token): string | undefined {
  switch (t.type) {
    case "fontFamily":
      return (t.value as string[]).map((f) => (/\s/.test(f) ? `"${f}"` : f)).join(", ");
    case "cubicBezier":
      return `cubic-bezier(${(t.value as number[]).join(", ")})`;
    case "typography":
      return undefined; // expanded into -size / -weight below
    default:
      return String(t.value);
  }
}

export function renderCss(tokens: Token[] = publicTokens()): string {
  const lines: string[] = [];
  for (const t of tokens) {
    const v = cssValue(t);
    if (v !== undefined) {
      lines.push(`  ${t.cssVar}: ${t.type === "color" ? v.toLowerCase() : v};`);
    } else if (t.type === "typography") {
      const { fontSize, fontWeight } = t.value as { fontSize: string; fontWeight: number };
      lines.push(`  ${t.cssVar}-size: ${fontSize};`, `  ${t.cssVar}-weight: ${fontWeight};`);
    }
  }
  return [
    "/*",
    " * GENERATED from tokens.json by `pnpm --filter @tandem/cinnabar-tokens build`. Do not edit.",
    " * Cinnabar (ethiccode.in/cinnabar). The compliance gate treats this package as",
    " * the only place literal colors may appear (PLAN.md §3.5).",
    " */",
    ":root {",
    ...lines,
    "}",
    "",
  ].join("\n");
}
