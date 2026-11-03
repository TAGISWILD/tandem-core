//! Entity-level 3-way semantic merge engine (PLAN.md §6).
//!
//! `merge(path, base, ours, theirs)` parses all three versions with
//! Tree-sitter and splits each into named entities: imports, functions,
//! classes and their members, and so on. It merges per entity and splices the
//! result from the original bytes. It falls back to a plain line merge whenever
//! the entity view isn't safe: unsupported language, inputs that don't parse,
//! unnamed statements changed on both sides, or a result that doesn't re-parse.
//! A clean result is a *candidate*; the orchestrator still type-checks and
//! tests it in a sandbox before it counts (PLAN.md §6.7).

mod extract;
mod merge;

use serde::Serialize;
use tree_sitter::{Parser, Tree};

pub use merge::merge_text;

/// Inputs above this size go straight to the line merge (PLAN.md §6.7).
pub const MAX_SEMANTIC_BYTES: usize = 1024 * 1024;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Lang {
    TypeScript,
    Tsx,
    Python,
}

impl Lang {
    pub fn from_path(path: &str) -> Option<Self> {
        let ext = path.rsplit_once('.')?.1;
        match ext {
            "ts" | "mts" | "cts" => Some(Self::TypeScript),
            "tsx" => Some(Self::Tsx),
            "py" | "pyi" => Some(Self::Python),
            _ => None,
        }
    }

    fn language(self) -> tree_sitter::Language {
        match self {
            Self::TypeScript => tree_sitter_typescript::LANGUAGE_TYPESCRIPT.into(),
            Self::Tsx => tree_sitter_typescript::LANGUAGE_TSX.into(),
            Self::Python => tree_sitter_python::LANGUAGE.into(),
        }
    }

    /// Entity key namespace: `ts:<path>#...` / `py:<path>#...` (PLAN.md §6.2).
    pub fn key_namespace(self) -> &'static str {
        match self {
            Self::TypeScript | Self::Tsx => "ts",
            Self::Python => "py",
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
pub enum ConflictKind {
    #[serde(rename = "modify/modify")]
    ModifyModify,
    #[serde(rename = "add/add")]
    AddAdd,
    #[serde(rename = "delete/modify")]
    DeleteModify,
    #[serde(rename = "decorator_order")]
    DecoratorOrder,
    #[serde(rename = "parse_error")]
    ParseError,
    /// From the line-merge fallback; not tied to one entity.
    #[serde(rename = "text")]
    Text,
}

#[derive(Clone, Debug, Serialize)]
pub struct Conflict {
    pub kind: ConflictKind,
    /// e.g. `ts:src/a.ts#class:Foo/method:bar`; None for whole-file text conflicts.
    pub entity_key: Option<String>,
    pub base: Option<String>,
    pub ours: Option<String>,
    pub theirs: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(tag = "kind", content = "reason", rename_all = "snake_case")]
pub enum Strategy {
    Semantic,
    LineFallback(String),
}

#[derive(Clone, Debug, Serialize)]
pub struct MergeOutcome {
    pub clean: bool,
    /// The merged file. Contains conflict markers when `clean` is false.
    pub text: String,
    pub conflicts: Vec<Conflict>,
    pub strategy: Strategy,
    /// Entities changed on both sides that were merged automatically.
    pub auto_resolved: usize,
}

fn parse(lang: Lang, src: &str) -> Option<Tree> {
    let mut parser = Parser::new();
    parser.set_language(&lang.language()).ok()?;
    parser.parse(src, None)
}

fn line_merge(base: &str, ours: &str, theirs: &str, reason: &str) -> MergeOutcome {
    let strategy = Strategy::LineFallback(reason.to_string());
    match merge_text(base, ours, theirs) {
        Ok(text) => MergeOutcome {
            clean: true,
            text,
            conflicts: Vec::new(),
            strategy,
            auto_resolved: 0,
        },
        Err(text) => MergeOutcome {
            clean: false,
            text,
            conflicts: vec![Conflict {
                kind: ConflictKind::Text,
                entity_key: None,
                base: None,
                ours: None,
                theirs: None,
            }],
            strategy,
            auto_resolved: 0,
        },
    }
}

/// 3-way merge of one file. `path` picks the grammar and namespaces entity keys.
pub fn merge(path: &str, base: &str, ours: &str, theirs: &str) -> MergeOutcome {
    let Some(lang) = Lang::from_path(path) else {
        return line_merge(base, ours, theirs, "unsupported language");
    };
    if [base, ours, theirs].iter().any(|s| s.len() > MAX_SEMANTIC_BYTES) {
        return line_merge(base, ours, theirs, "file larger than 1 MiB");
    }
    let trees: Vec<Option<Tree>> = [base, ours, theirs].iter().map(|s| parse(lang, s)).collect();
    let [Some(bt), Some(ot), Some(tt)] = [&trees[0], &trees[1], &trees[2]] else {
        return line_merge(base, ours, theirs, "parser unavailable");
    };
    if bt.root_node().has_error() || ot.root_node().has_error() || tt.root_node().has_error() {
        return line_merge(base, ours, theirs, "an input does not parse");
    }

    let (bc, oc, tc) = (
        extract::extract_file(lang, base, bt.root_node()),
        extract::extract_file(lang, ours, ot.root_node()),
        extract::extract_file(lang, theirs, tt.root_node()),
    );
    let mut ctx = merge::Ctx {
        key_prefix: format!("{}:{path}#", lang.key_namespace()),
        ..Default::default()
    };
    let side = |src, c| merge::Side { src, c };
    let Some(text) = merge::merge_container(&mut ctx, "", side(base, &bc), side(ours, &oc), side(theirs, &tc)) else {
        return line_merge(base, ours, theirs, "unnamed top-level statements changed on both sides");
    };

    if ctx.conflicts.is_empty() {
        let valid = parse(lang, &text).is_some_and(|t| !t.root_node().has_error());
        if !valid {
            // Never hand back a semantic result that no longer parses.
            let mut fallback = line_merge(base, ours, theirs, "semantic result did not re-parse");
            if !fallback.clean {
                fallback.conflicts[0].kind = ConflictKind::ParseError;
            }
            return fallback;
        }
    }

    MergeOutcome {
        clean: ctx.conflicts.is_empty(),
        text,
        conflicts: ctx.conflicts,
        strategy: Strategy::Semantic,
        auto_resolved: ctx.auto_resolved,
    }
}

/// Lists the entity keys in a file: for `tandem_resolve_entities` (PLAN.md §6.6) and debugging.
pub fn entity_keys(path: &str, src: &str) -> Option<Vec<String>> {
    let lang = Lang::from_path(path)?;
    let tree = parse(lang, src)?;
    let c = extract::extract_file(lang, src, tree.root_node());
    let ns = format!("{}:{path}#", lang.key_namespace());
    let mut out = Vec::new();
    fn walk(c: &extract::Container, scope: &str, ns: &str, out: &mut Vec<String>) {
        for it in &c.items {
            if it.text_keyed {
                continue;
            }
            let key = format!("{scope}{}", it.key);
            out.push(format!("{ns}{key}"));
            if let Some(inner) = &it.inner {
                walk(&inner.body, &format!("{key}/"), ns, out);
            }
        }
    }
    walk(&c, "", &ns, &mut out);
    Some(out)
}
