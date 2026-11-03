use merge_engine::{ConflictKind, Strategy, merge, merge_text};

fn clean(path: &str, base: &str, ours: &str, theirs: &str) -> String {
    let out = merge(path, base, ours, theirs);
    assert!(
        out.clean,
        "expected clean merge, got {:#?}\n---\n{}",
        out.conflicts, out.text
    );
    assert_eq!(out.strategy, Strategy::Semantic, "unexpected fallback");
    out.text
}

// ── TypeScript ─────────────────────────────────────────────────────────

const TS_BASE: &str = r#"import { a } from "./a";

export function one(): number {
  return 1;
}
"#;

#[test]
fn ts_both_append_functions_at_end_where_line_merge_conflicts() {
    let ours = format!("{TS_BASE}\nexport function two(): number {{\n  return 2;\n}}\n");
    let theirs = format!("{TS_BASE}\nexport function three(): number {{\n  return 3;\n}}\n");
    assert!(
        merge_text(TS_BASE, &ours, &theirs).is_err(),
        "line merge should conflict here"
    );

    let merged = clean("src/m.ts", TS_BASE, &ours, &theirs);
    let (two, three) = (
        merged.find("function two").unwrap(),
        merged.find("function three").unwrap(),
    );
    assert!(two < three, "ours' addition goes before theirs':\n{merged}");
    assert_eq!(merged.matches("function one").count(), 1);
}

#[test]
fn ts_disjoint_edits_to_different_functions() {
    let base = "function a() {\n  return 1;\n}\n\nfunction b() {\n  return 2;\n}\n";
    let ours = base.replace("return 1", "return 10");
    let theirs = base.replace("return 2", "return 20");
    let merged = clean("x.ts", base, &ours, &theirs);
    assert!(merged.contains("return 10") && merged.contains("return 20"));
}

#[test]
fn ts_same_function_same_line_is_structured_conflict() {
    let base = "export function f() {\n  return 1;\n}\n";
    let out = merge("src/f.ts", base, &base.replace('1', "2"), &base.replace('1', "3"));
    assert!(!out.clean);
    assert_eq!(out.conflicts.len(), 1);
    assert_eq!(out.conflicts[0].kind, ConflictKind::ModifyModify);
    assert_eq!(out.conflicts[0].entity_key.as_deref(), Some("ts:src/f.ts#function:f"));
    assert!(out.text.contains("<<<<<<<") && out.text.contains(">>>>>>>"));
}

#[test]
fn ts_same_function_disjoint_lines_merge_inside_entity() {
    let base = "function f() {\n  const x = 1;\n  const y = 2;\n  const z = 3;\n  return x + y + z;\n}\n";
    let ours = base.replace("const x = 1", "const x = 10");
    let theirs = base.replace("const z = 3", "const z = 30");
    let out = merge("f.ts", base, &ours, &theirs);
    assert!(out.clean, "{:#?}", out.conflicts);
    assert_eq!(out.auto_resolved, 1);
    assert!(out.text.contains("x = 10") && out.text.contains("z = 30"));
}

#[test]
fn ts_named_imports_union() {
    let base = "import { a } from \"./lib\";\n\nexport const v = a;\n";
    let ours = "import { a, b } from \"./lib\";\n\nexport const v = a;\n";
    let theirs = "import { a, c } from \"./lib\";\n\nexport const v = a;\n";
    let merged = clean("i.ts", base, ours, theirs);
    assert!(merged.starts_with("import { a, b, c } from \"./lib\";"), "{merged}");
}

#[test]
fn ts_import_removed_on_one_side_stays_removed() {
    let base = "import { a, b } from \"./lib\";\n";
    let ours = "import { a } from \"./lib\";\n";
    let theirs = "import { a, b, c } from \"./lib\";\n";
    assert_eq!(clean("i.ts", base, ours, theirs), "import { a, c } from \"./lib\";\n");
}

#[test]
fn ts_different_new_imports_both_kept() {
    let base = "import { a } from \"./a\";\n\nconst x = a;\n";
    let ours = "import { a } from \"./a\";\nimport { b } from \"./b\";\n\nconst x = a;\n";
    let theirs = "import { a } from \"./a\";\nimport { c } from \"./c\";\n\nconst x = a;\n";
    let merged = clean("i.ts", base, ours, theirs);
    assert!(merged.contains("from \"./b\"") && merged.contains("from \"./c\""));
}

#[test]
fn ts_class_methods_added_on_both_sides() {
    let base = "export class Repo {\n  name = \"x\";\n\n  open() {\n    return 1;\n  }\n}\n";
    let ours = base.replace("  open() {", "  close() {\n    return 0;\n  }\n\n  open() {");
    let theirs = base.replace(
        "    return 1;\n  }\n",
        "    return 1;\n  }\n\n  sync() {\n    return 2;\n  }\n",
    );
    let merged = clean("r.ts", base, &ours, &theirs);
    for m in ["close()", "open()", "sync()", "name = \"x\""] {
        assert_eq!(merged.matches(m).count(), 1, "{m} in:\n{merged}");
    }
    assert!(merged.trim_end().ends_with('}'));
}

#[test]
fn ts_class_method_conflict_reports_member_key() {
    let base = "class A {\n  m() {\n    return 1;\n  }\n}\n";
    let out = merge("a.ts", base, &base.replace('1', "2"), &base.replace('1', "3"));
    assert!(!out.clean);
    assert_eq!(out.conflicts[0].entity_key.as_deref(), Some("ts:a.ts#class:A/method:m"));
}

#[test]
fn ts_interface_fields_added_on_both_sides() {
    let base = "export interface Lease {\n  id: string;\n}\n";
    let ours = "export interface Lease {\n  id: string;\n  ttl: number;\n}\n";
    let theirs = "export interface Lease {\n  id: string;\n  holder: string;\n}\n";
    let merged = clean("l.ts", base, ours, theirs);
    assert!(
        merged.contains("ttl: number;") && merged.contains("holder: string;"),
        "{merged}"
    );
}

#[test]
fn ts_delete_vs_modify_conflicts() {
    let base = "function keep() {}\n\nfunction gone() {\n  return 1;\n}\n";
    let ours = "function keep() {}\n";
    let theirs = base.replace("return 1", "return 2");
    let out = merge("d.ts", base, ours, &theirs);
    assert!(!out.clean);
    assert_eq!(out.conflicts[0].kind, ConflictKind::DeleteModify);
}

#[test]
fn ts_delete_vs_untouched_deletes() {
    let base = "function keep() {}\n\nfunction gone() {}\n";
    let merged = clean("d.ts", base, "function keep() {}\n", base);
    assert!(!merged.contains("gone"));
}

#[test]
fn ts_identical_additions_appear_once() {
    let base = "const a = 1;\n";
    let both = "const a = 1;\n\nexport function helper() {}\n";
    assert_eq!(clean("h.ts", base, both, both).matches("helper").count(), 1);
}

#[test]
fn ts_add_add_same_name_different_body_conflicts() {
    let out = merge(
        "h.ts",
        "",
        "function h() { return 1; }\n",
        "function h() { return 2; }\n",
    );
    assert!(!out.clean);
    assert_eq!(out.conflicts[0].kind, ConflictKind::AddAdd);
}

#[test]
fn ts_overloads_are_one_entity() {
    let src = "function f(a: string): void;\nfunction f(a: number): void;\nfunction f(a: unknown) {}\n";
    assert_eq!(
        merge_engine::entity_keys("o.ts", src).unwrap(),
        vec!["ts:o.ts#function:f"]
    );
}

#[test]
fn ts_unnamed_statements_changed_on_both_sides_fall_back() {
    let base = "console.log(1);\n";
    let out = merge("s.ts", base, "console.log(2);\n", "console.log(3);\n");
    assert!(matches!(out.strategy, Strategy::LineFallback(_)));
    assert!(!out.clean);
}

#[test]
fn tsx_is_supported() {
    let base = "export function A() {\n  return <div />;\n}\n";
    let ours = format!("{base}\nexport function B() {{\n  return <span />;\n}}\n");
    let theirs = format!("{base}\nexport function C() {{\n  return <p />;\n}}\n");
    let merged = clean("c.tsx", base, &ours, &theirs);
    assert!(merged.contains("function B") && merged.contains("function C"));
}

#[test]
fn unparsable_input_falls_back_to_line_merge() {
    let out = merge("bad.ts", "function (\n", "function (\n// a\n", "function (\n");
    assert_eq!(out.strategy, Strategy::LineFallback("an input does not parse".into()));
}

#[test]
fn unsupported_language_falls_back() {
    let out = merge("README.md", "a\n", "b\n", "a\n");
    assert!(out.clean && out.text == "b\n");
    assert!(matches!(out.strategy, Strategy::LineFallback(_)));
}

#[test]
fn conflicts_serialise_for_events() {
    let base = "export function f() {\n  return 1;\n}\n";
    let out = merge("src/f.ts", base, &base.replace('1', "2"), &base.replace('1', "3"));
    let json = serde_json::to_value(&out).unwrap();
    assert_eq!(json["conflicts"][0]["kind"], "modify/modify");
    assert_eq!(json["strategy"]["kind"], "semantic");
}

// ── Python ─────────────────────────────────────────────────────────────

const PY_BASE: &str = "from app import route\n\n\ndef one():\n    return 1\n";

#[test]
fn py_both_append_functions() {
    let ours = format!("{PY_BASE}\n\ndef two():\n    return 2\n");
    let theirs = format!("{PY_BASE}\n\ndef three():\n    return 3\n");
    let merged = clean("m.py", PY_BASE, &ours, &theirs);
    assert!(merged.contains("def two") && merged.contains("def three"));
}

#[test]
fn py_from_import_union() {
    let base = "from typing import Any\n\nx: Any = 1\n";
    let ours = "from typing import Any, Optional\n\nx: Any = 1\n";
    let theirs = "from typing import Any, Union\n\nx: Any = 1\n";
    assert!(clean("t.py", base, ours, theirs).starts_with("from typing import Any, Optional, Union\n"));
}

#[test]
fn py_class_methods_added_on_both_sides() {
    let base = "class Repo:\n    def open(self):\n        return 1\n";
    let ours = format!("{base}\n    def close(self):\n        return 0\n");
    let theirs = format!("{base}\n    def sync(self):\n        return 2\n");
    let merged = clean("r.py", base, &ours, &theirs);
    for m in ["def open", "def close", "def sync"] {
        assert_eq!(merged.matches(m).count(), 1, "{merged}");
    }
}

#[test]
fn py_decorators_appended_on_both_sides_union_in_order() {
    let base = "@app.route(\"/\")\ndef index():\n    return 1\n";
    let ours = "@app.route(\"/\")\n@login_required\ndef index():\n    return 1\n";
    let theirs = "@app.route(\"/\")\n@cache(60)\ndef index():\n    return 1\n";
    assert_eq!(
        clean("v.py", base, ours, theirs),
        "@app.route(\"/\")\n@login_required\n@cache(60)\ndef index():\n    return 1\n"
    );
}

#[test]
fn py_decorator_reorder_is_a_conflict() {
    let base = "@a\n@b\ndef f():\n    pass\n";
    let ours = "@b\n@a\ndef f():\n    pass\n";
    let theirs = "@a\n@b\n@c\ndef f():\n    pass\n";
    let out = merge("d.py", base, ours, theirs);
    assert!(!out.clean);
    assert_eq!(out.conflicts[0].kind, ConflictKind::DecoratorOrder);
    assert_eq!(out.conflicts[0].entity_key.as_deref(), Some("py:d.py#function:f"));
}

#[test]
fn py_decorator_plus_body_edit_merge() {
    let base = "@a\ndef f():\n    x = 1\n    return x\n";
    let ours = "@a\n@b\ndef f():\n    x = 1\n    return x\n";
    let theirs = "@a\ndef f():\n    x = 2\n    return x\n";
    assert_eq!(
        clean("d.py", base, ours, theirs),
        "@a\n@b\ndef f():\n    x = 2\n    return x\n"
    );
}

#[test]
fn py_main_block_is_an_entity() {
    let src = "def f():\n    pass\n\nif __name__ == '__main__':\n    f()\n";
    assert_eq!(
        merge_engine::entity_keys("m.py", src).unwrap(),
        vec!["py:m.py#function:f", "py:m.py#main"]
    );
}

#[test]
fn entity_keys_nest_members() {
    let src = "class A:\n    x = 1\n\n    def m(self):\n        pass\n";
    assert_eq!(
        merge_engine::entity_keys("k.py", src).unwrap(),
        vec!["py:k.py#class:A", "py:k.py#class:A/var:x", "py:k.py#class:A/method:m"]
    );
}

#[test]
fn merges_are_byte_preserving_when_one_side_unchanged() {
    let base =
        "// header comment\nimport { a } from \"a\";\n\n\n/** doc */\nexport class K {\n  // inner\n  m() {}\n}\n";
    let theirs = base.replace("m() {}", "m() {}\n  n() {}");
    assert_eq!(clean("k.ts", base, base, &theirs), theirs);
}

#[test]
fn swapping_sides_keeps_the_same_entities() {
    let base = "class A {\n  m() {}\n}\n\nfunction f() {}\n";
    let ours = base
        .replace("  m() {}", "  m() {}\n  n() {}")
        .replace("function f() {}", "function f() {}\n\nfunction g() {}");
    let theirs = base
        .replace("  m() {}", "  m() {}\n  o() {}")
        .replace("function f() {}", "function f() {}\n\nfunction h() {}");
    let ot = clean("s.ts", base, &ours, &theirs);
    let to = clean("s.ts", base, &theirs, &ours);
    let mut a = merge_engine::entity_keys("s.ts", &ot).unwrap();
    let mut b = merge_engine::entity_keys("s.ts", &to).unwrap();
    a.sort();
    b.sort();
    assert_eq!(a, b);
    assert_eq!(a.len(), 7, "{a:?}");
}
