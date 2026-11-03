// Builds registry.json: the machine-readable component registry served by
// the MCP server (tandem_get_component, PLAN.md §3.1). Each entry is a
// TypeScript AST blueprint derived from the component's source with the
// compiler API, plus its CSS section, the tokens that CSS depends on, and the
// hand-written metadata in registry.ts.

import { readFileSync } from "node:fs";
import ts from "typescript";
import { COMPONENTS, type ComponentMeta } from "./registry.ts";

const SRC = new URL("./", import.meta.url);

export interface PropBlueprint {
  name: string;
  type: string;
  optional: boolean;
  default?: string;
  doc?: string;
}

export interface ElementBlueprint {
  tag: string;
  className?: string;
  attributes: string[];
  children: ElementBlueprint[];
}

export interface ComponentBlueprint extends ComponentMeta {
  props: { interface: string; extends: string[]; members: PropBlueprint[] };
  /** JSX tree of the component's return value (conditional branches included). */
  tree: ElementBlueprint[];
  classNames: string[];
  tokens: string[];
  imports: string[];
  source: string;
  css: string;
}

function docOf(node: ts.Node, sf: ts.SourceFile): string | undefined {
  const ranges = ts.getLeadingCommentRanges(sf.text, node.getFullStart()) ?? [];
  const docs = ranges
    .map((r) => sf.text.slice(r.pos, r.end))
    .filter((c) => c.startsWith("/**"))
    .map((c) => c.replace(/^\/\*\*\s*|\s*\*\/$/g, "").replace(/^\s*\*\s?/gm, "").trim());
  return docs.at(-1) || undefined;
}

function jsxTree(node: ts.Node, sf: ts.SourceFile): ElementBlueprint[] {
  const out: ElementBlueprint[] = [];
  const visit = (n: ts.Node, into: ElementBlueprint[]) => {
    if (ts.isJsxElement(n) || ts.isJsxSelfClosingElement(n)) {
      const opening = ts.isJsxElement(n) ? n.openingElement : n;
      const el: ElementBlueprint = { tag: opening.tagName.getText(sf), attributes: [], children: [] };
      for (const attr of opening.attributes.properties) {
        if (ts.isJsxAttribute(attr)) {
          const name = attr.name.getText(sf);
          el.attributes.push(name);
          if (name === "className" && attr.initializer) {
            const m = attr.initializer.getText(sf).match(/cn-[a-z0-9_-]+(?!-\$)/);
            if (m) el.className = m[0];
          }
        } else {
          el.attributes.push(`{...${attr.expression.getText(sf)}}`);
        }
      }
      into.push(el);
      if (ts.isJsxElement(n)) n.children.forEach((c) => visit(c, el.children));
      return;
    }
    ts.forEachChild(n, (c) => visit(c, into));
  };
  visit(node, out);
  return out;
}

function cssSection(css: string, name: string): string {
  const m = css.match(new RegExp(`/\\* @component ${name} \\*/\\n([\\s\\S]*?)(?=\\n/\\* @component |$)`));
  if (!m) throw new Error(`styles.css has no @component ${name} section`);
  return m[1].trim() + "\n";
}

export function blueprint(meta: ComponentMeta, css: string): ComponentBlueprint {
  const source = readFileSync(new URL(meta.file, SRC), "utf8");
  const sf = ts.createSourceFile(meta.file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);

  const propsName = `${meta.export}Props`;
  const iface = sf.statements.find((s): s is ts.InterfaceDeclaration => ts.isInterfaceDeclaration(s) && s.name.text === propsName);
  const fn = sf.statements.find((s): s is ts.FunctionDeclaration => ts.isFunctionDeclaration(s) && s.name?.text === meta.export);
  if (!iface || !fn) throw new Error(`${meta.file}: expected interface ${propsName} and function ${meta.export}`);
  if (!fn.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)) throw new Error(`${meta.export} is not exported`);

  // Defaults come from the destructured parameter: ({ variant = "primary" }).
  const defaults = new Map<string, string>();
  const param = fn.parameters[0];
  if (param && ts.isObjectBindingPattern(param.name)) {
    for (const el of param.name.elements) {
      if (el.initializer) defaults.set(el.name.getText(sf), el.initializer.getText(sf));
    }
  }

  const members: PropBlueprint[] = iface.members.filter(ts.isPropertySignature).map((m) => ({
    name: m.name.getText(sf),
    type: m.type?.getText(sf) ?? "unknown",
    optional: Boolean(m.questionToken),
    default: defaults.get(m.name.getText(sf)),
    doc: docOf(m, sf),
  }));

  const imports = sf.statements
    .filter(ts.isImportDeclaration)
    .map((i) => (i.moduleSpecifier as ts.StringLiteral).text);
  const section = cssSection(css, meta.name);
  return {
    ...meta,
    props: {
      interface: propsName,
      extends: iface.heritageClauses?.flatMap((h) => h.types.map((t) => t.getText(sf))) ?? [],
      members,
    },
    tree: jsxTree(fn, sf),
    classNames: [...new Set(source.match(/cn-[a-z0-9_-]+(?<!-)/g) ?? [])].sort(),
    tokens: [...new Set(section.match(/var\(--[a-z0-9-]+\)/g)?.map((v) => v.slice(4, -1)) ?? [])].sort(),
    imports,
    source,
    css: section,
  };
}

export function buildRegistry(): { $description: string; components: ComponentBlueprint[] } {
  const css = readFileSync(new URL("styles.css", SRC), "utf8");
  return {
    $description: "GENERATED by `pnpm --filter @tandem/cinnabar-ui build`. Cinnabar component blueprints for the MCP registry.",
    components: COMPONENTS.map((m) => blueprint(m, css)),
  };
}

export function renderRegistry(): string {
  return JSON.stringify(buildRegistry(), null, 2) + "\n";
}
