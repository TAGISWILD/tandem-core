//! 3-way entity matching and splicing (PLAN.md §6.3, §6.4).

use std::collections::{BTreeSet, HashMap};

use crate::extract::{Container, Decorators, ImportList, Item};
use crate::{Conflict, ConflictKind};

#[derive(Clone, Copy)]
pub struct Side<'a> {
    pub src: &'a str,
    pub c: &'a Container,
}

#[derive(Default)]
pub struct Ctx {
    pub conflicts: Vec<Conflict>,
    pub auto_resolved: usize,
    /// e.g. `ts:src/a.ts#`; entity keys are reported as `<prefix><scope><key>`.
    pub key_prefix: String,
}

enum Out {
    Text(String),
    Drop,
}

#[derive(Clone, Copy, PartialEq)]
enum Origin {
    Ours,
    OursAdded,
    TheirsAdded,
}

fn item_text<'a>(s: Side<'a>, it: &Item) -> &'a str {
    &s.src[it.range.clone()]
}

/// Plain 3-way text merge with the trivial cases short-circuited.
/// Err carries the text with diff3-style conflict markers.
pub fn merge_text(base: &str, ours: &str, theirs: &str) -> Result<String, String> {
    if ours == theirs || theirs == base {
        return Ok(ours.to_string());
    }
    if ours == base {
        return Ok(theirs.to_string());
    }
    diffy::merge(base, ours, theirs)
}

fn markers(ours: &str, theirs: &str) -> String {
    let nl = |s: &str| {
        if s.ends_with('\n') || s.is_empty() {
            String::new()
        } else {
            "\n".into()
        }
    };
    format!(
        "<<<<<<< ours\n{ours}{}=======\n{theirs}{}>>>>>>> theirs\n",
        nl(ours),
        nl(theirs)
    )
}

fn push_chunk(out: &mut String, chunk: &str) {
    if !out.is_empty() && !out.ends_with('\n') && !chunk.starts_with('\n') && !chunk.is_empty() {
        out.push('\n');
    }
    out.push_str(chunk);
}

fn text_keys(c: &Container) -> BTreeSet<&str> {
    c.items
        .iter()
        .filter(|i| i.text_keyed)
        .map(|i| i.key.as_str())
        .collect()
}

/// Merges one container. Returns None when it can't be done safely at entity
/// level, so the caller falls back to a line merge of the whole container.
pub fn merge_container(ctx: &mut Ctx, scope: &str, b: Side, o: Side, t: Side) -> Option<String> {
    // Unnamed statements are keyed by their text, so an edit looks like
    // delete + add. If both sides touched them, two different "adds" could
    // both survive and silently duplicate logic. Leave that to the line merge.
    let (bk, ok, tk) = (text_keys(b.c), text_keys(o.c), text_keys(t.c));
    if ok != bk && tk != bk {
        return None;
    }

    let index = |s: Side<'_>| -> HashMap<String, usize> {
        s.c.items
            .iter()
            .enumerate()
            .map(|(i, it)| (it.key.clone(), i))
            .collect()
    };
    let (bi, oi, ti) = (index(b), index(o), index(t));

    let mut keys: Vec<&str> = Vec::new();
    for s in [o, t, b] {
        for it in &s.c.items {
            if !keys.contains(&it.key.as_str()) {
                keys.push(&it.key);
            }
        }
    }

    let mut decided: HashMap<String, Out> = HashMap::new();
    for key in &keys {
        let out = decide(
            ctx,
            scope,
            key,
            (b, lookup(b, &bi, key)),
            (o, lookup(o, &oi, key)),
            (t, lookup(t, &ti, key)),
        );
        decided.insert((*key).to_string(), out);
    }

    // Order: ours' sequence, then each theirs-only item after its nearest
    // preceding theirs neighbour that exists in the result. Items added by
    // either side at the same anchor go ours first, then theirs.
    let mut order: Vec<(String, Origin)> =
        o.c.items
            .iter()
            .map(|it| {
                (
                    it.key.clone(),
                    if bi.contains_key(&it.key) {
                        Origin::Ours
                    } else {
                        Origin::OursAdded
                    },
                )
            })
            .collect();
    for (idx, it) in t.c.items.iter().enumerate() {
        if oi.contains_key(&it.key) {
            continue;
        }
        let anchor = t.c.items[..idx]
            .iter()
            .rev()
            .find_map(|p| order.iter().position(|(k, _)| *k == p.key));
        let mut pos = anchor.map_or(0, |a| a + 1);
        while pos < order.len() && matches!(order[pos].1, Origin::OursAdded | Origin::TheirsAdded) {
            pos += 1;
        }
        order.insert(pos, (it.key.clone(), Origin::TheirsAdded));
    }

    let mut out = String::new();
    for (key, _) in &order {
        if let Some(Out::Text(s)) = decided.get(key) {
            push_chunk(&mut out, s);
        }
    }

    match merge_text(suffix(b), suffix(o), suffix(t)) {
        Ok(s) => push_chunk(&mut out, &s),
        Err(marked) => {
            record(
                ctx,
                ConflictKind::Text,
                &format!("{scope}<trailing>"),
                Some(suffix(b)),
                Some(suffix(o)),
                Some(suffix(t)),
            );
            push_chunk(&mut out, &marked);
        }
    }
    Some(out)
}

fn record(ctx: &mut Ctx, kind: ConflictKind, key: &str, base: Option<&str>, ours: Option<&str>, theirs: Option<&str>) {
    ctx.conflicts.push(Conflict {
        kind,
        entity_key: Some(format!("{}{key}", ctx.key_prefix)),
        base: base.map(str::to_owned),
        ours: ours.map(str::to_owned),
        theirs: theirs.map(str::to_owned),
    });
}

type Slot<'a> = (Side<'a>, Option<&'a Item>);

fn lookup<'a>(s: Side<'a>, idx: &HashMap<String, usize>, key: &str) -> Option<&'a Item> {
    idx.get(key).map(|&i| &s.c.items[i])
}

fn suffix<'a>(s: Side<'a>) -> &'a str {
    &s.src[s.c.suffix.clone()]
}

/// (leading trivia, header, closing, trailing, body) of a class-like item.
fn inner_parts<'a>(s: Side<'a>, it: &Item) -> (&'a str, &'a str, &'a str, &'a str, &'a str) {
    let inner = it.inner.as_ref().expect("checked by caller");
    (
        &s.src[it.range.start..inner.head.start],
        &s.src[inner.head.clone()],
        &s.src[inner.tail.clone()],
        &s.src[inner.tail.end..it.range.end],
        &s.src[inner.body.range.clone()],
    )
}

fn inner_body<'a>(s: Side<'a>, it: &'a Item) -> Side<'a> {
    Side {
        src: s.src,
        c: &it.inner.as_ref().expect("checked by caller").body,
    }
}

fn def<'a>(s: Side<'a>, d: &Decorators) -> &'a str {
    &s.src[d.def_range.clone()]
}

fn decide(ctx: &mut Ctx, scope: &str, key: &str, b: Slot, o: Slot, t: Slot) -> Out {
    let path = format!("{scope}{key}");
    match (b.1, o.1, t.1) {
        (None, Some(oi), None) => Out::Text(item_text(o.0, oi).into()),
        (None, None, Some(ti)) => Out::Text(item_text(t.0, ti).into()),
        (None, Some(oi), Some(ti)) => {
            let (os, ts) = (item_text(o.0, oi), item_text(t.0, ti));
            if os == ts {
                return Out::Text(os.into());
            }
            if let (Some(ol), Some(tl)) = (&oi.import, &ti.import)
                && let Some(s) = union_imports(None, ol, tl, o.0, oi)
            {
                ctx.auto_resolved += 1;
                return Out::Text(s);
            }
            record(ctx, ConflictKind::AddAdd, &path, None, Some(os), Some(ts));
            Out::Text(markers(os, ts))
        }
        (Some(bi), Some(oi), Some(ti)) => modify3(ctx, &path, (b.0, bi), (o.0, oi), (t.0, ti)),
        (Some(bi), None, Some(ti)) => delete_modify(ctx, &path, item_text(b.0, bi), None, Some(item_text(t.0, ti))),
        (Some(bi), Some(oi), None) => delete_modify(ctx, &path, item_text(b.0, bi), Some(item_text(o.0, oi)), None),
        (Some(_), None, None) | (None, None, None) => Out::Drop,
    }
}

fn delete_modify(ctx: &mut Ctx, path: &str, base: &str, ours: Option<&str>, theirs: Option<&str>) -> Out {
    let kept = ours.or(theirs).unwrap_or_default();
    if kept == base {
        return Out::Drop; // deleted on one side, untouched on the other
    }
    record(ctx, ConflictKind::DeleteModify, path, Some(base), ours, theirs);
    Out::Text(markers(ours.unwrap_or(""), theirs.unwrap_or("")))
}

fn modify3(ctx: &mut Ctx, path: &str, b: (Side, &Item), o: (Side, &Item), t: (Side, &Item)) -> Out {
    let (bs, os, ts) = (item_text(b.0, b.1), item_text(o.0, o.1), item_text(t.0, t.1));
    if os == ts || ts == bs {
        return Out::Text(os.into());
    }
    if os == bs {
        return Out::Text(ts.into());
    }

    // Both sides changed this entity.
    if let (Some(_), Some(_), Some(_)) = (&b.1.inner, &o.1.inner, &t.1.inner)
        && b.1.kind == o.1.kind
        && o.1.kind == t.1.kind
    {
        return merge_inner(ctx, path, b, o, t);
    }
    if let (Some(bl), Some(ol), Some(tl)) = (&b.1.import, &o.1.import, &t.1.import)
        && let Some(s) = union_imports(Some(bl), ol, tl, o.0, o.1)
    {
        ctx.auto_resolved += 1;
        return Out::Text(s);
    }
    if let (Some(bd), Some(od), Some(td)) = (&b.1.decorators, &o.1.decorators, &t.1.decorators) {
        return merge_decorated(ctx, path, (b.0, b.1, bd), (o.0, o.1, od), (t.0, t.1, td));
    }

    match merge_text(bs, os, ts) {
        Ok(s) => {
            ctx.auto_resolved += 1;
            Out::Text(s)
        }
        Err(marked) => {
            record(ctx, ConflictKind::ModifyModify, path, Some(bs), Some(os), Some(ts));
            Out::Text(marked)
        }
    }
}

/// Class/interface changed on both sides: merge leading trivia, header, the
/// member list (recursively), the closing part and trailing text.
fn merge_inner(ctx: &mut Ctx, path: &str, b: (Side, &Item), o: (Side, &Item), t: (Side, &Item)) -> Out {
    let (pb, po, pt) = (inner_parts(b.0, b.1), inner_parts(o.0, o.1), inner_parts(t.0, t.1));
    let before = ctx.conflicts.len();
    let mut out = String::new();
    let text_part =
        |ctx: &mut Ctx, label: &str, bs: &str, os: &str, ts: &str, out: &mut String| match merge_text(bs, os, ts) {
            Ok(s) => out.push_str(&s),
            Err(marked) => {
                record(
                    ctx,
                    ConflictKind::ModifyModify,
                    &format!("{path}<{label}>"),
                    Some(bs),
                    Some(os),
                    Some(ts),
                );
                out.push_str(&marked);
            }
        };
    text_part(ctx, "leading", pb.0, po.0, pt.0, &mut out);
    text_part(ctx, "header", pb.1, po.1, pt.1, &mut out);

    let scope = format!("{path}/");
    match merge_container(
        ctx,
        &scope,
        inner_body(b.0, b.1),
        inner_body(o.0, o.1),
        inner_body(t.0, t.1),
    ) {
        Some(s) => out.push_str(&s),
        None => text_part(ctx, "body", pb.4, po.4, pt.4, &mut out),
    }

    text_part(ctx, "closing", pb.2, po.2, pt.2, &mut out);
    text_part(ctx, "trailing", pb.3, po.3, pt.3, &mut out);
    if ctx.conflicts.len() == before {
        ctx.auto_resolved += 1;
    }
    Out::Text(out)
}

/// Named import specifiers behave like a set (PLAN.md §6.4): keep what both
/// kept, add what either added, drop what either removed. Only applies when
/// everything outside the specifier list is identical.
fn union_imports(b: Option<&ImportList>, o: &ImportList, t: &ImportList, os: Side, oi: &Item) -> Option<String> {
    if o.outer_key != t.outer_key || b.is_some_and(|b| b.outer_key != o.outer_key) {
        return None;
    }
    let base: &[String] = b.map_or(&[], |b| &b.specs);
    let removed = |s: &String| base.contains(s) && (!o.specs.contains(s) || !t.specs.contains(s));
    let mut specs: Vec<&String> = o.specs.iter().filter(|s| !removed(s)).collect();
    specs.extend(t.specs.iter().filter(|s| !base.contains(s) && !o.specs.contains(s)));
    if specs.is_empty() {
        return None;
    }

    let joined = |sep: &str| specs.iter().map(|s| s.as_str()).collect::<Vec<_>>().join(sep);
    let src = os.src;
    let original = &src[o.list_range.clone()];
    let list = if original.starts_with('{') {
        if o.multiline {
            let close_indent = &src[src[..o.list_range.end].rfind('\n').map_or(0, |i| i + 1)..o.list_range.end - 1];
            let body: String = specs.iter().map(|s| format!("{}{s},\n", o.indent)).collect();
            format!("{{\n{body}{close_indent}}}")
        } else if o.spaced {
            format!("{{ {} }}", joined(", "))
        } else {
            format!("{{{}}}", joined(", "))
        }
    } else if o.multiline {
        joined(&format!(",\n{}", o.indent))
    } else {
        joined(", ")
    };
    Some(format!(
        "{}{list}{}",
        &src[oi.range.start..o.list_range.start],
        &src[o.list_range.end..oi.range.end]
    ))
}

/// Python decorators are order-sensitive (PLAN.md §6.4): take one side's list
/// if the other kept the base, or union when both only appended. Anything else
/// (reorders, removals on both sides, inserts in the middle) is a conflict.
fn merge_decorated(
    ctx: &mut Ctx,
    path: &str,
    b: (Side, &Item, &Decorators),
    o: (Side, &Item, &Decorators),
    t: (Side, &Item, &Decorators),
) -> Out {
    let (bl, ol, tl) = (&b.2.lines, &o.2.lines, &t.2.lines);
    let decorators: Option<Vec<String>> = if ol == bl || ol == tl {
        Some(tl.clone())
    } else if tl == bl {
        Some(ol.clone())
    } else if ol.starts_with(bl) && tl.starts_with(bl) {
        let mut merged = ol.clone();
        merged.extend(tl[bl.len()..].iter().filter(|d| !ol.contains(d)).cloned());
        Some(merged)
    } else {
        None
    };

    let body = merge_text(def(b.0, b.2), def(o.0, o.2), def(t.0, t.2));

    let src = o.0.src;
    let leading = &src[o.1.range.start..o.2.range.start];
    let mut conflicted = false;
    let deco_text = match &decorators {
        Some(list) => list.iter().map(|d| format!("{}{d}\n", o.2.indent)).collect(),
        None => {
            conflicted = true;
            let render = |l: &[String]| l.iter().map(|d| format!("{}{d}\n", o.2.indent)).collect::<String>();
            record(
                ctx,
                ConflictKind::DecoratorOrder,
                path,
                Some(&render(bl)),
                Some(&render(ol)),
                Some(&render(tl)),
            );
            markers(&render(ol), &render(tl))
        }
    };
    let body_text = match body {
        Ok(s) => s,
        Err(marked) => {
            conflicted = true;
            record(
                ctx,
                ConflictKind::ModifyModify,
                path,
                Some(def(b.0, b.2)),
                Some(def(o.0, o.2)),
                Some(def(t.0, t.2)),
            );
            marked
        }
    };
    if !conflicted {
        ctx.auto_resolved += 1;
    }
    Out::Text(format!("{leading}{deco_text}{body_text}"))
}
