//! Cinnabar AST compliance gate (PLAN.md §3.5).
//!
//! Parses TSX/TS with tree-sitter-typescript and CSS with tree-sitter-css,
//! then reports:
//!
//! | rule                 | where     | what |
//! |----------------------|-----------|------|
//! | `raw-color`          | TSX, CSS  | hex / rgb() / hsl() / oklch() / ... literals; named colors in CSS |
//! | `font-family`        | TSX, CSS  | any family other than `var(--font-sans)` / `var(--font-mono)` |
//! | `tailwind-arbitrary` | TSX       | arbitrary-value classes such as `bg-[#fff]` or `p-[13px]` |
//! | `inline-style`       | TSX       | `style={{...}}` setting visual properties |
//! | `off-scale`          | CSS       | px spacing/radius/font-size off the scale (on-scale literals warn) |
//! | `raw-element`        | TSX, apps | `<button>`, `<input>`, `<select>`, `<textarea>` where a primitive exists |
//!
//! Escape hatch: `cinnabar-allow: <rule> <reason>` in a comment on the same
//! line or the line above. The violation is then kept but marked `allowed`,
//! so its use is still logged as an event. A reason is mandatory.

use std::ops::Range;

use serde::Serialize;
use tree_sitter::{Node, Parser};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum Rule {
    RawColor,
    FontFamily,
    TailwindArbitrary,
    InlineStyle,
    OffScale,
    RawElement,
}

impl Rule {
    pub fn name(self) -> &'static str {
        match self {
            Rule::RawColor => "raw-color",
            Rule::FontFamily => "font-family",
            Rule::TailwindArbitrary => "tailwind-arbitrary",
            Rule::InlineStyle => "inline-style",
            Rule::OffScale => "off-scale",
            Rule::RawElement => "raw-element",
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Severity {
    Error,
    Warning,
}

#[derive(Clone, Debug, Serialize)]
pub struct Violation {
    pub rule: Rule,
    pub severity: Severity,
    pub file: String,
    pub line: usize,
    pub column: usize,
    pub snippet: String,
    pub message: String,
    /// Waived by a `cinnabar-allow` comment, with this reason.
    pub allowed: Option<String>,
}

impl Violation {
    /// Errors that aren't waived block the merge.
    pub fn blocking(&self) -> bool {
        self.severity == Severity::Error && self.allowed.is_none()
    }
}

/// Path scoping. Paths are repo-relative with `/` separators.
#[derive(Clone, Debug)]
pub struct Policy {
    /// Literal values are legal here (the token source).
    pub token_paths: Vec<String>,
    /// Raw form elements are banned here (app code; primitives live elsewhere).
    pub app_paths: Vec<String>,
}

impl Default for Policy {
    fn default() -> Self {
        Self {
            token_paths: vec!["packages/cinnabar-tokens/".into()],
            app_paths: vec!["apps/".into()],
        }
    }
}

const SPACE_SCALE: &[u32] = &[4, 8, 12, 16, 24, 32, 48, 64];
const RADIUS_SCALE: &[u32] = &[6, 12, 16, 20, 24, 999];
const FONT_SCALE: &[u32] = &[13, 14, 16, 18, 24, 36, 48, 64];
const COLOR_FUNCTIONS: &[&str] = &[
    "rgb", "rgba", "hsl", "hsla", "hwb", "lab", "lch", "oklab", "oklch", "color",
];
const RAW_ELEMENTS: &[&str] = &["button", "input", "select", "textarea"];
const CSS_COLOR_KEYWORDS_OK: &[&str] = &[
    "transparent",
    "currentcolor",
    "inherit",
    "initial",
    "unset",
    "revert",
    "none",
];
/// Common CSS named colors; enough to catch `color: red` without a full table.
const CSS_NAMED_COLORS: &[&str] = &[
    "black",
    "white",
    "red",
    "green",
    "blue",
    "yellow",
    "orange",
    "purple",
    "pink",
    "gray",
    "grey",
    "silver",
    "maroon",
    "navy",
    "teal",
    "olive",
    "lime",
    "aqua",
    "cyan",
    "magenta",
    "fuchsia",
    "brown",
    "gold",
    "coral",
    "salmon",
    "tomato",
    "crimson",
    "indigo",
    "violet",
    "beige",
    "ivory",
    "khaki",
    "tan",
    "lavender",
    "turquoise",
];

pub fn check_file(path: &str, src: &str, policy: &Policy) -> Vec<Violation> {
    let under = |prefixes: &[String]| prefixes.iter().any(|p| path.starts_with(p.as_str()));
    let ext = path.rsplit_once('.').map_or("", |(_, e)| e);
    let mut ctx = Ctx {
        path,
        src,
        literals_ok: under(&policy.token_paths),
        app: under(&policy.app_paths),
        out: Vec::new(),
    };
    match ext {
        "tsx" | "jsx" => ctx.check_ts(tree_sitter_typescript::LANGUAGE_TSX.into()),
        "ts" | "mts" | "cts" => ctx.check_ts(tree_sitter_typescript::LANGUAGE_TYPESCRIPT.into()),
        "css" => ctx.check_css(),
        _ => {}
    }
    let mut out = ctx.out;
    apply_waivers(src, &mut out);
    out.sort_by_key(|v| (v.line, v.column));
    out
}

struct Ctx<'a> {
    path: &'a str,
    src: &'a str,
    literals_ok: bool,
    app: bool,
    out: Vec<Violation>,
}

fn walk<'t>(node: Node<'t>, f: &mut impl FnMut(Node<'t>)) {
    f(node);
    let mut cursor = node.walk();
    for child in node.children(&mut cursor) {
        walk(child, f);
    }
}

impl<'a> Ctx<'a> {
    fn text(&self, n: Node) -> &'a str {
        &self.src[n.byte_range()]
    }

    fn push(&mut self, rule: Rule, severity: Severity, at: Range<usize>, message: impl Into<String>) {
        let (line, column) = position(self.src, at.start);
        let snippet: String = self.src[at].chars().take(80).collect();
        self.out.push(Violation {
            rule,
            severity,
            file: self.path.to_string(),
            line,
            column,
            snippet,
            message: message.into(),
            allowed: None,
        });
    }

    // ── TSX / TS ───────────────────────────────────────────────────────

    fn check_ts(&mut self, lang: tree_sitter::Language) {
        let Some(tree) = parse(lang, self.src) else { return };
        let mut nodes = Vec::new();
        walk(tree.root_node(), &mut |n| nodes.push(n));
        for n in nodes {
            match n.kind() {
                "string_fragment" if !self.literals_ok => self.scan_string(n),
                "jsx_attribute" => self.check_jsx_attribute(n),
                "jsx_opening_element" | "jsx_self_closing_element" if self.app => {
                    if let Some(name) = n.child_by_field_name("name") {
                        let tag = self.text(name);
                        if RAW_ELEMENTS.contains(&tag) {
                            let primitive = match tag {
                                "button" => "Button",
                                "select" => "Select",
                                _ => "Input",
                            };
                            self.push(
                                Rule::RawElement,
                                Severity::Error,
                                name.byte_range(),
                                format!("raw <{tag}>: use <{primitive}> from @tandem/cinnabar-ui"),
                            );
                        }
                    }
                }
                _ => {}
            }
        }
    }

    fn scan_string(&mut self, frag: Node) {
        let s = self.text(frag);
        let base = frag.start_byte();
        let arbitrary = find_tailwind_arbitrary(s);
        // A color inside `bg-[#fff]` is reported once, as the arbitrary class.
        let inside = |off: usize| arbitrary.iter().any(|&(a, l)| off >= a && off < a + l);
        for (off, len) in find_colors(s).into_iter().filter(|&(o, _)| !inside(o)) {
            let lit = &s[off..off + len];
            self.push(
                Rule::RawColor,
                Severity::Error,
                base + off..base + off + len,
                format!("literal color {lit}: use a Cinnabar token, e.g. var(--color-accent)"),
            );
        }
        for (off, len) in arbitrary {
            let class = &s[off..off + len];
            self.push(
                Rule::TailwindArbitrary,
                Severity::Error,
                base + off..base + off + len,
                format!("arbitrary Tailwind value `{class}`: use a token-backed class"),
            );
        }
    }

    fn check_jsx_attribute(&mut self, attr: Node) {
        let mut cursor = attr.walk();
        let children: Vec<Node> = attr.named_children(&mut cursor).collect();
        let Some(name) = children.first() else { return };
        if self.text(*name) != "style" {
            return;
        }
        // style={{ ... }}: jsx_expression > object > pair
        let mut pairs = Vec::new();
        for c in &children[1..] {
            walk(*c, &mut |n| {
                if n.kind() == "pair" {
                    pairs.push(n);
                }
            });
        }
        for pair in pairs {
            let Some(key) = pair.child_by_field_name("key") else {
                continue;
            };
            let prop = self.text(key).trim_matches(|c| c == '"' || c == '\'');
            if !is_visual_property(prop) {
                continue;
            }
            if prop == "fontFamily" {
                self.push(
                    Rule::FontFamily,
                    Severity::Error,
                    pair.byte_range(),
                    "inline fontFamily: Cinnabar fonts come from var(--font-sans) / var(--font-mono)",
                );
            }
            self.push(
                Rule::InlineStyle,
                Severity::Error,
                pair.byte_range(),
                format!("inline style `{prop}`: use a @tandem/cinnabar-ui component or a token-backed class"),
            );
        }
    }

    // ── CSS ────────────────────────────────────────────────────────────

    fn check_css(&mut self) {
        if self.literals_ok {
            return;
        }
        let Some(tree) = parse(tree_sitter_css::LANGUAGE.into(), self.src) else {
            return;
        };
        let mut decls = Vec::new();
        walk(tree.root_node(), &mut |n| {
            if n.kind() == "declaration" {
                decls.push(n);
            }
        });
        for decl in decls {
            self.check_declaration(decl);
        }
    }

    fn check_declaration(&mut self, decl: Node) {
        let mut cursor = decl.walk();
        let parts: Vec<Node> = decl.named_children(&mut cursor).collect();
        let Some(prop_node) = parts.iter().find(|n| n.kind() == "property_name") else {
            return;
        };
        let prop = self.text(*prop_node).to_ascii_lowercase();
        let values: Vec<Node> = parts.iter().copied().filter(|n| n.kind() != "property_name").collect();
        let value_text = self.src[values.first().map_or(decl.end_byte(), |v| v.start_byte())..decl.end_byte()]
            .trim_end_matches(';')
            .trim();

        // Colors anywhere in the value.
        let mut nodes = Vec::new();
        for v in &values {
            walk(*v, &mut |n| nodes.push(n));
        }
        for n in &nodes {
            match n.kind() {
                "color_value" => self.push(
                    Rule::RawColor,
                    Severity::Error,
                    n.byte_range(),
                    format!("literal color {}: use a Cinnabar token", self.text(*n)),
                ),
                "call_expression" => {
                    let fname = n
                        .child_by_field_name("function_name")
                        .or_else(|| n.named_child(0))
                        .map(|f| self.text(f).to_ascii_lowercase())
                        .unwrap_or_default();
                    if COLOR_FUNCTIONS.contains(&fname.as_str()) {
                        self.push(
                            Rule::RawColor,
                            Severity::Error,
                            n.byte_range(),
                            format!("literal color {fname}(): use a Cinnabar token"),
                        );
                    }
                }
                "plain_value" if is_color_property(&prop) => {
                    let word = self.text(*n).to_ascii_lowercase();
                    if CSS_NAMED_COLORS.contains(&word.as_str()) && !CSS_COLOR_KEYWORDS_OK.contains(&word.as_str()) {
                        self.push(
                            Rule::RawColor,
                            Severity::Error,
                            n.byte_range(),
                            format!("named color `{word}`: use a Cinnabar token"),
                        );
                    }
                }
                _ => {}
            }
        }

        // Fonts.
        if prop == "font-family" {
            let ok = value_text == "inherit"
                || value_text.starts_with("var(--font-sans")
                || value_text.starts_with("var(--font-mono");
            if !ok {
                self.push(
                    Rule::FontFamily,
                    Severity::Error,
                    decl.byte_range(),
                    format!("font-family `{value_text}`: use var(--font-sans) or var(--font-mono)"),
                );
            }
        } else if prop == "font" && value_text != "inherit" && (value_text.contains('"') || value_text.contains('\'')) {
            self.push(
                Rule::FontFamily,
                Severity::Error,
                decl.byte_range(),
                "font shorthand names a family: use var(--font-sans) / var(--font-mono)",
            );
        }

        // Scale.
        let scale = if is_spacing_property(&prop) {
            Some(("spacing", SPACE_SCALE, "var(--space-*)"))
        } else if prop.contains("radius") {
            Some(("radius", RADIUS_SCALE, "var(--radius-*)"))
        } else if prop == "font-size" {
            Some(("font size", FONT_SCALE, "var(--text-*-size)"))
        } else {
            None
        };
        if let Some((what, allowed, token)) = scale {
            for n in &nodes {
                if !matches!(n.kind(), "integer_value" | "float_value") {
                    continue;
                }
                let lit = self.text(*n);
                let Some(num) = lit.strip_suffix("px") else { continue };
                let Ok(px) = num.parse::<f64>() else { continue };
                if px == 0.0 {
                    continue;
                }
                let on_scale = px.fract() == 0.0 && allowed.contains(&(px as u32));
                let (severity, msg) = if on_scale {
                    (
                        Severity::Warning,
                        format!("{what} {lit} is on the scale but literal: prefer {token}"),
                    )
                } else {
                    (
                        Severity::Error,
                        format!("{what} {lit} is off the Cinnabar scale: use {token}"),
                    )
                };
                self.push(Rule::OffScale, severity, n.byte_range(), msg);
            }
        }
    }
}

fn parse(lang: tree_sitter::Language, src: &str) -> Option<tree_sitter::Tree> {
    let mut parser = Parser::new();
    parser.set_language(&lang).ok()?;
    parser.parse(src, None)
}

fn position(src: &str, byte: usize) -> (usize, usize) {
    let before = &src[..byte];
    let line = before.matches('\n').count() + 1;
    let col = before.rfind('\n').map_or(byte, |i| byte - i - 1) + 1;
    (line, col)
}

fn is_ident(c: u8) -> bool {
    c.is_ascii_alphanumeric() || c == b'_' || c == b'-'
}

/// Byte ranges of color literals inside a string: `#rgb[a]`, `#rrggbb[aa]`, `rgb(...)` and friends.
pub fn find_colors(s: &str) -> Vec<(usize, usize)> {
    let b = s.as_bytes();
    let mut out = Vec::new();
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'#' && (i == 0 || !(is_ident(b[i - 1]) || b[i - 1] == b'&')) {
            let mut j = i + 1;
            while j < b.len() && b[j].is_ascii_hexdigit() {
                j += 1;
            }
            let n = j - i - 1;
            if matches!(n, 3 | 4 | 6 | 8) && (j == b.len() || !is_ident(b[j])) {
                out.push((i, j - i));
                i = j;
                continue;
            }
        }
        if b[i].is_ascii_alphabetic() && (i == 0 || !is_ident(b[i - 1])) {
            let mut j = i;
            while j < b.len() && b[j].is_ascii_alphabetic() {
                j += 1;
            }
            let word = s[i..j].to_ascii_lowercase();
            if j < b.len() && b[j] == b'(' && COLOR_FUNCTIONS.contains(&word.as_str()) {
                let end = s[j..].find(')').map_or(b.len(), |k| j + k + 1);
                out.push((i, end - i));
                i = end;
                continue;
            }
            i = j;
            continue;
        }
        i += 1;
    }
    out
}

/// Byte ranges of Tailwind arbitrary-value classes, e.g. `bg-[#fff]`,
/// `hover:p-[13px]`, `[mask-type:luminance]`.
pub fn find_tailwind_arbitrary(s: &str) -> Vec<(usize, usize)> {
    let mut out = Vec::new();
    let mut offset = 0;
    for token in s.split(|c: char| c.is_whitespace()) {
        let start = offset;
        offset += token.len() + 1;
        let Some(open) = token.find('[') else { continue };
        if !token.ends_with(']') || open + 2 > token.len() {
            continue;
        }
        let prefix = &token[..open];
        let inner = &token[open + 1..token.len() - 1];
        let prefix_ok = prefix
            .bytes()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || b":!-/.".contains(&c));
        let utility = prefix.ends_with('-');
        let arbitrary_property = prefix.is_empty() || prefix.ends_with(':');
        if prefix_ok && (utility || (arbitrary_property && inner.contains(':') && !inner.contains(' '))) {
            out.push((start, token.len()));
        }
    }
    out
}

fn is_visual_property(p: &str) -> bool {
    [
        "color",
        "background",
        "fontSize",
        "fontFamily",
        "fontWeight",
        "lineHeight",
        "letterSpacing",
        "boxShadow",
        "outline",
        "gap",
        "opacity",
        "fill",
        "stroke",
        "textShadow",
    ]
    .contains(&p)
        || ["border", "margin", "padding", "background", "outline"]
            .iter()
            .any(|pre| p.starts_with(pre))
}

fn is_color_property(p: &str) -> bool {
    p == "color"
        || p.starts_with("background")
        || p.starts_with("border")
        || p.starts_with("outline")
        || matches!(
            p,
            "fill" | "stroke" | "box-shadow" | "text-shadow" | "caret-color" | "accent-color" | "text-decoration-color"
        )
}

fn is_spacing_property(p: &str) -> bool {
    p.starts_with("padding")
        || p.starts_with("margin")
        || matches!(
            p,
            "gap" | "row-gap" | "column-gap" | "inset" | "top" | "right" | "bottom" | "left"
        )
}

/// `cinnabar-allow: <rule> <reason>` on the violation's line or the line above.
fn apply_waivers(src: &str, out: &mut [Violation]) {
    let lines: Vec<&str> = src.lines().collect();
    for v in out.iter_mut() {
        for idx in [v.line.checked_sub(1), v.line.checked_sub(2)].into_iter().flatten() {
            let Some(line) = lines.get(idx) else { continue };
            let Some(pos) = line.find("cinnabar-allow:") else {
                continue;
            };
            // Strip comment closers: `*/`, and `*/}` for JSX `{/* ... */}`.
            let mut rest = line[pos + "cinnabar-allow:".len()..].trim();
            while let Some(r) = rest.strip_suffix('}').or_else(|| rest.strip_suffix("*/")) {
                rest = r.trim_end();
            }
            let mut words = rest.splitn(2, char::is_whitespace);
            if words.next() == Some(v.rule.name()) {
                let reason = words.next().unwrap_or("").trim();
                if !reason.is_empty() {
                    v.allowed = Some(reason.to_string());
                    break;
                }
            }
        }
    }
}
