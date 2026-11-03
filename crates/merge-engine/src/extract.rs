//! Entity extraction (PLAN.md §6.2).
//!
//! A container (a file, or a class/interface body) becomes a list of `Item`s
//! whose byte ranges exactly tile the container, followed by a trailing
//! `suffix`. Each item owns its leading blank lines and comments, so
//! concatenating item texts in any order reproduces valid source. Splicing
//! never re-prints code; it only reorders and replaces original byte ranges.

use std::ops::Range;

use tree_sitter::Node;

use crate::Lang;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Kind {
    Import,
    Function,
    Class,
    Interface,
    TypeAlias,
    Enum,
    Namespace,
    Variable,
    Method,
    Field,
    Main,
    /// Anything without a stable name. Keyed by its normalised text.
    Statement,
}

#[derive(Debug)]
pub struct Container {
    pub range: Range<usize>,
    pub items: Vec<Item>,
    /// Trailing whitespace and comments after the last item.
    pub suffix: Range<usize>,
}

#[derive(Debug)]
pub struct Item {
    pub key: String,
    pub kind: Kind,
    pub range: Range<usize>,
    /// Text-keyed items have no stable identity (see `merge::text_keyed_conflict`).
    pub text_keyed: bool,
    pub inner: Option<Inner>,
    pub import: Option<ImportList>,
    pub decorators: Option<Decorators>,
}

/// A class/interface: `head` + member container + `tail`.
#[derive(Debug)]
pub struct Inner {
    pub head: Range<usize>,
    pub body: Container,
    pub tail: Range<usize>,
}

/// The named-specifier list of an import, so two sides' additions can be unioned.
#[derive(Debug)]
pub struct ImportList {
    pub specs: Vec<String>,
    /// Bytes to replace with the merged list (TS: the `{...}`; Python: first..last name).
    pub list_range: Range<usize>,
    pub multiline: bool,
    pub indent: String,
    /// TS braces with inner spaces, `{ a }` vs `{a}`.
    pub spaced: bool,
    /// Everything outside the list must match across sides to union safely.
    pub outer_key: String,
}

/// Python decorators: an ordered list, then the definition itself.
#[derive(Debug)]
pub struct Decorators {
    pub lines: Vec<String>,
    /// From the start of the first decorator's line to the start of the definition's line.
    pub range: Range<usize>,
    pub indent: String,
    /// From the start of the definition's line to the item end.
    pub def_range: Range<usize>,
}

pub fn extract_file(lang: Lang, src: &str, root: Node) -> Container {
    let children: Vec<Node> = collect_children(root);
    build_container(lang, src, &children, 0..src.len(), 0)
}

fn collect_children<'t>(node: Node<'t>) -> Vec<Node<'t>> {
    let mut cursor = node.walk();
    node.children(&mut cursor).collect()
}

fn text<'s>(src: &'s str, node: Node) -> &'s str {
    &src[node.byte_range()]
}

fn field_text<'s>(src: &'s str, node: Node, field: &str) -> Option<&'s str> {
    node.child_by_field_name(field).map(|n| text(src, n))
}

fn line_end(src: &str, pos: usize) -> usize {
    let rest = &src.as_bytes()[pos..];
    let mut i = 0;
    while i < rest.len() && (rest[i] == b' ' || rest[i] == b'\t' || rest[i] == b'\r') {
        i += 1;
    }
    if i < rest.len() && rest[i] == b'\n' {
        pos + i + 1
    } else {
        pos
    }
}

fn line_start(src: &str, pos: usize) -> usize {
    src[..pos].rfind('\n').map_or(0, |i| i + 1)
}

fn indent_at(src: &str, pos: usize) -> String {
    src[line_start(src, pos)..pos].to_string()
}

fn build_container(lang: Lang, src: &str, children: &[Node], range: Range<usize>, depth: usize) -> Container {
    let mut items: Vec<Item> = Vec::new();
    let mut pending = range.start;
    let mut i = 0;

    while i < children.len() {
        let node = children[i];
        i += 1;
        if node.start_byte() < range.start || node.end_byte() > range.end {
            continue;
        }
        if node.kind() == "comment" || !node.is_named() {
            // Separators (`;` `,`) stick to the previous item; comments to the next.
            if !node.is_named()
                && let Some(last) = items.last_mut()
                && node.start_byte() >= last.range.end
            {
                last.range.end = line_end(src, node.end_byte()).min(range.end);
                pending = last.range.end;
            }
            continue;
        }

        let mut end = node.end_byte();
        // A comment that starts on the same line belongs to this item.
        while i < children.len() {
            let next = children[i];
            let same_line = next.start_position().row == node.end_position().row;
            if same_line && (next.kind() == "comment" || (!next.is_named() && matches!(text(src, next), ";" | ","))) {
                end = next.end_byte();
                i += 1;
            } else {
                break;
            }
        }
        let end = line_end(src, end).min(range.end).max(pending);

        let mut item = identify(lang, src, node, depth);
        item.range = pending..end;
        pending = end;

        // TS overloads: consecutive signatures + implementation share a key.
        if let Some(prev) = items.last_mut()
            && prev.key == item.key
            && prev.kind == Kind::Function
            && item.kind == Kind::Function
        {
            prev.range.end = item.range.end;
            continue;
        }
        items.push(item);
    }

    disambiguate(&mut items);
    Container {
        range: range.clone(),
        items,
        suffix: pending..range.end,
    }
}

/// Repeated keys (e.g. a Python name defined twice) get `#2`, `#3`... in order.
fn disambiguate(items: &mut [Item]) {
    let mut seen: std::collections::HashMap<String, usize> = std::collections::HashMap::new();
    for item in items.iter_mut() {
        let n = seen.entry(item.key.clone()).or_insert(0);
        *n += 1;
        if *n > 1 {
            item.key = format!("{}#{}", item.key, n);
        }
    }
}

fn leaf(key: String, kind: Kind) -> Item {
    Item {
        key,
        kind,
        range: 0..0,
        text_keyed: false,
        inner: None,
        import: None,
        decorators: None,
    }
}

fn statement(src: &str, node: Node) -> Item {
    let normalised: String = text(src, node).split_whitespace().collect::<Vec<_>>().join(" ");
    let mut item = leaf(format!("stmt:{:016x}", fnv1a(normalised.as_bytes())), Kind::Statement);
    item.text_keyed = true;
    item
}

fn fnv1a(bytes: &[u8]) -> u64 {
    bytes.iter().fold(0xcbf29ce484222325u64, |h, b| {
        (h ^ u64::from(*b)).wrapping_mul(0x100000001b3)
    })
}

fn identify(lang: Lang, src: &str, node: Node, depth: usize) -> Item {
    match lang {
        Lang::TypeScript | Lang::Tsx => identify_ts(lang, src, node, depth),
        Lang::Python => identify_py(lang, src, node, depth),
    }
}

// ── TypeScript ─────────────────────────────────────────────────────────

fn identify_ts(lang: Lang, src: &str, node: Node, depth: usize) -> Item {
    let named = |prefix: &str, kind: Kind| field_text(src, node, "name").map(|n| leaf(format!("{prefix}:{n}"), kind));
    let item = match node.kind() {
        "import_statement" => Some(ts_import(src, node)),
        "export_statement" => match node.child_by_field_name("declaration") {
            Some(decl) => {
                let mut inner = identify_ts(lang, src, decl, depth);
                if inner.text_keyed {
                    None
                } else {
                    // `export class` keeps the class body recursion.
                    inner.inner = inner.inner.take();
                    Some(inner)
                }
            }
            None if text(src, node).starts_with("export default") => {
                Some(leaf("export:default".into(), Kind::Variable))
            }
            None => None,
        },
        "function_declaration" | "generator_function_declaration" | "function_signature" => {
            named("function", Kind::Function)
        }
        "class_declaration" | "abstract_class_declaration" => named("class", Kind::Class).map(|mut it| {
            it.inner = node
                .child_by_field_name("body")
                .map(|b| ts_body(lang, src, node, b, depth));
            it
        }),
        "interface_declaration" => named("interface", Kind::Interface).map(|mut it| {
            it.inner = node
                .child_by_field_name("body")
                .map(|b| ts_body(lang, src, node, b, depth));
            it
        }),
        "type_alias_declaration" => named("type", Kind::TypeAlias),
        "enum_declaration" => named("enum", Kind::Enum),
        "internal_module" | "module" => named("namespace", Kind::Namespace),
        "lexical_declaration" | "variable_declaration" => {
            let mut cursor = node.walk();
            let decls: Vec<Node> = node
                .named_children(&mut cursor)
                .filter(|c| c.kind() == "variable_declarator")
                .collect();
            match decls.as_slice() {
                [d] => d
                    .child_by_field_name("name")
                    .filter(|n| n.kind() == "identifier")
                    .map(|n| leaf(format!("const:{}", text(src, n)), Kind::Variable)),
                _ => None,
            }
        }
        // Class and interface members.
        "method_definition" | "method_signature" | "abstract_method_signature" if depth > 0 => {
            named("method", Kind::Method)
        }
        "public_field_definition" | "property_signature" if depth > 0 => named("field", Kind::Field),
        _ => None,
    };
    item.unwrap_or_else(|| statement(src, node))
}

fn ts_import(src: &str, node: Node) -> Item {
    let source = field_text(src, node, "source")
        .unwrap_or("")
        .trim_matches(|c| c == '"' || c == '\'' || c == '`');
    let full = text(src, node);
    let type_only = full.starts_with("import type");
    let has_clause = {
        let mut c = node.walk();
        node.named_children(&mut c).any(|n| n.kind() == "import_clause")
    };
    let key = match (has_clause, type_only) {
        (false, _) => format!("import:side-effect:{source}"),
        (true, true) => format!("import type:{source}"),
        (true, false) => format!("import:{source}"),
    };
    let mut item = leaf(key, Kind::Import);
    item.import = ts_named_imports(src, node);
    item
}

fn ts_named_imports(src: &str, node: Node) -> Option<ImportList> {
    let mut c = node.walk();
    let clause = node.named_children(&mut c).find(|n| n.kind() == "import_clause")?;
    let mut c2 = clause.walk();
    let named = clause.named_children(&mut c2).find(|n| n.kind() == "named_imports")?;
    let mut c3 = named.walk();
    let specs: Vec<String> = named
        .named_children(&mut c3)
        .filter(|n| n.kind() == "import_specifier")
        .map(|n| text(src, n).split_whitespace().collect::<Vec<_>>().join(" "))
        .collect();
    let list = text(src, named);
    let outer = format!(
        "{}{}",
        &src[node.start_byte()..named.start_byte()],
        &src[named.end_byte()..node.end_byte()]
    );
    let first_spec_indent = {
        let mut c4 = named.walk();
        named
            .named_children(&mut c4)
            .next()
            .map(|n| indent_at(src, n.start_byte()))
            .unwrap_or_default()
    };
    Some(ImportList {
        specs,
        list_range: named.byte_range(),
        multiline: list.contains('\n'),
        indent: first_spec_indent,
        spaced: list.starts_with("{ "),
        outer_key: outer.split_whitespace().collect::<Vec<_>>().join(" "),
    })
}

/// Members of a class/interface body, excluding the braces.
fn ts_body(lang: Lang, src: &str, decl: Node, body: Node, depth: usize) -> Inner {
    let children = collect_children(body);
    let open_end = children
        .first()
        .filter(|n| text(src, **n) == "{")
        .map_or(body.start_byte(), |n| n.end_byte());
    let close_start = children
        .last()
        .filter(|n| text(src, **n) == "}")
        .map_or(body.end_byte(), |n| n.start_byte());
    let start = line_end(src, open_end);
    let end = line_start(src, close_start).max(start);
    let body_c = build_container(lang, src, &children, start..end, depth + 1);
    Inner {
        head: decl.start_byte()..start,
        body: body_c,
        tail: end..decl.end_byte(),
    }
}

// ── Python ─────────────────────────────────────────────────────────────

fn identify_py(lang: Lang, src: &str, node: Node, depth: usize) -> Item {
    let def_kind = if depth == 0 {
        ("function", Kind::Function)
    } else {
        ("method", Kind::Method)
    };
    let named = |prefix: &str, kind: Kind, n: Node| {
        field_text(src, n, "name").map(|name| leaf(format!("{prefix}:{name}"), kind))
    };
    let item = match node.kind() {
        "import_statement" => {
            let mut c = node.walk();
            let names: Vec<&str> = node
                .children_by_field_name("name", &mut c)
                .map(|n| text(src, n))
                .collect();
            Some(leaf(format!("import:{}", names.join(",")), Kind::Import))
        }
        "future_import_statement" => {
            let mut it = leaf("from:__future__".into(), Kind::Import);
            it.import = py_from_names(src, node);
            Some(it)
        }
        "import_from_statement" => field_text(src, node, "module_name").map(|m| {
            let mut it = leaf(format!("from:{m}"), Kind::Import);
            it.import = py_from_names(src, node);
            it
        }),
        "function_definition" => named(def_kind.0, def_kind.1, node),
        "class_definition" => named("class", Kind::Class, node).map(|mut it| {
            it.inner = node
                .child_by_field_name("body")
                .map(|b| py_body(lang, src, node, b, depth));
            it
        }),
        "decorated_definition" => node.child_by_field_name("definition").map(|def| {
            let mut it = identify_py(lang, src, def, depth);
            it.decorators = Some(py_decorators(src, node, def));
            it
        }),
        "expression_statement" => {
            let mut c = node.walk();
            let first = node.named_children(&mut c).next();
            first
                .filter(|n| n.kind() == "assignment")
                .and_then(|a| a.child_by_field_name("left"))
                .filter(|l| l.kind() == "identifier")
                .map(|l| {
                    leaf(
                        format!("var:{}", text(src, l)),
                        if depth == 0 { Kind::Variable } else { Kind::Field },
                    )
                })
        }
        "if_statement" if depth == 0 => node
            .child_by_field_name("condition")
            .map(|c| text(src, c).replace('\'', "\"").split_whitespace().collect::<String>())
            .filter(|c| c == "__name__==\"__main__\"")
            .map(|_| leaf("main".into(), Kind::Main)),
        _ => None,
    };
    item.unwrap_or_else(|| statement(src, node))
}

fn py_from_names(src: &str, node: Node) -> Option<ImportList> {
    let mut c = node.walk();
    let names: Vec<Node> = node.children_by_field_name("name", &mut c).collect();
    let (first, last) = (names.first()?, names.last()?);
    if names.iter().any(|n| n.kind() == "wildcard_import") {
        return None;
    }
    let list_range = first.start_byte()..last.end_byte();
    let outer = format!(
        "{}{}",
        &src[node.start_byte()..list_range.start],
        &src[list_range.end..node.end_byte()]
    );
    Some(ImportList {
        specs: names
            .iter()
            .map(|n| text(src, *n).split_whitespace().collect::<Vec<_>>().join(" "))
            .collect(),
        multiline: src[list_range.clone()].contains('\n'),
        indent: indent_at(src, first.start_byte()),
        list_range,
        spaced: false,
        outer_key: outer.split_whitespace().collect::<Vec<_>>().join(" "),
    })
}

fn py_decorators(src: &str, decorated: Node, def: Node) -> Decorators {
    let mut c = decorated.walk();
    let decos: Vec<Node> = decorated
        .named_children(&mut c)
        .filter(|n| n.kind() == "decorator")
        .collect();
    let start = decos
        .first()
        .map_or(decorated.start_byte(), |d| line_start(src, d.start_byte()));
    let def_line = line_start(src, def.start_byte());
    Decorators {
        lines: decos.iter().map(|d| text(src, *d).trim().to_string()).collect(),
        indent: decos
            .first()
            .map(|d| indent_at(src, d.start_byte()))
            .unwrap_or_default(),
        range: start..def_line,
        def_range: def_line..line_end(src, decorated.end_byte()),
    }
}

/// A Python block: starts at the first statement's line so every member owns its indentation.
fn py_body(lang: Lang, src: &str, decl: Node, block: Node, depth: usize) -> Inner {
    let children = collect_children(block);
    let start = line_start(src, block.start_byte()).max(decl.start_byte());
    // `class A: pass` on one line has no separate body line; keep it whole.
    if start <= decl.start_byte() {
        let end = line_end(src, decl.end_byte());
        return Inner {
            head: decl.start_byte()..end,
            body: Container {
                range: end..end,
                items: Vec::new(),
                suffix: end..end,
            },
            tail: end..end,
        };
    }
    let end = line_end(src, block.end_byte());
    let body_c = build_container(lang, src, &children, start..end, depth + 1);
    Inner {
        head: decl.start_byte()..start,
        body: body_c,
        tail: end..line_end(src, decl.end_byte()).max(end),
    }
}
