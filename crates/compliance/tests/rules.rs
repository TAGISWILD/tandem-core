use cinnabar_compliance::{Policy, Rule, Severity, Violation, check_file, find_colors, find_tailwind_arbitrary};

fn check(path: &str, src: &str) -> Vec<Violation> {
    check_file(path, src, &Policy::default())
}

fn rules(v: &[Violation]) -> Vec<(Rule, usize)> {
    v.iter().filter(|x| x.blocking()).map(|x| (x.rule, x.line)).collect()
}

#[test]
fn tsx_raw_colors_in_strings() {
    let src = "const a = \"#F2542D\";\nconst b = `rgb(0, 0, 0)`;\nconst c = { color: 'hsl(10 20% 30%)' };\nconst ok = \"#section-2 and var(--color-accent)\";\n";
    assert_eq!(
        rules(&check("apps/web/x.tsx", src)),
        vec![(Rule::RawColor, 1), (Rule::RawColor, 2), (Rule::RawColor, 3)]
    );
}

#[test]
fn tsx_inline_visual_style_and_font() {
    let src = "export const A = () => <div style={{ padding: 4, fontFamily: \"Inter\", width: \"100%\" }} />;\n";
    let v = check("apps/web/a.tsx", src);
    let r: Vec<Rule> = v.iter().map(|x| x.rule).collect();
    assert!(r.contains(&Rule::InlineStyle), "{v:?}");
    assert!(r.contains(&Rule::FontFamily), "{v:?}");
    assert_eq!(
        v.iter().filter(|x| x.rule == Rule::InlineStyle).count(),
        2,
        "width is layout, not visual: {v:?}"
    );
}

#[test]
fn tsx_tailwind_arbitrary_values() {
    let src =
        "export const A = () => <p className=\"p-4 bg-[#fff] hover:text-[13px] [mask-type:luminance] w-full\" />;\n";
    let v: Vec<String> = check("apps/web/a.tsx", src)
        .into_iter()
        .filter(|x| x.rule == Rule::TailwindArbitrary)
        .map(|x| x.snippet)
        .collect();
    assert_eq!(v, vec!["bg-[#fff]", "hover:text-[13px]", "[mask-type:luminance]"]);
    let colors = check("apps/web/a.tsx", src)
        .into_iter()
        .filter(|x| x.rule == Rule::RawColor)
        .count();
    assert_eq!(
        colors, 0,
        "the color inside bg-[#fff] is reported once, as the arbitrary class"
    );
}

#[test]
fn tailwind_scanner_ignores_prose() {
    assert!(find_tailwind_arbitrary("see note [1] and [a b]").is_empty());
    assert_eq!(find_tailwind_arbitrary("m-[3px]").len(), 1);
}

#[test]
fn color_scanner_edges() {
    assert_eq!(find_colors("#abc #abcd #aabbcc #aabbccdd").len(), 4);
    assert!(find_colors("#ab #abcde issue#123 &#x27; --rgb(1) myrgb(1)").is_empty());
}

#[test]
fn raw_form_elements_banned_only_in_apps() {
    let src = "export const A = () => <form><button>Go</button><input /></form>;\n";
    assert_eq!(
        rules(&check("apps/web/a.tsx", src)),
        vec![(Rule::RawElement, 1), (Rule::RawElement, 1)]
    );
    assert!(rules(&check("packages/cinnabar-ui/src/button.tsx", src)).is_empty());
}

#[test]
fn css_colors_fonts_and_scale() {
    let src = ".a {\n  color: #fff;\n  background: rgba(0, 0, 0, 0.5);\n  border-color: red;\n  font-family: Inter, sans-serif;\n  padding: 13px 16px;\n  border-radius: 7px;\n  margin: 0;\n  color: var(--color-text);\n  border: 1px solid transparent;\n}\n";
    let v = check("apps/web/app/x.css", src);
    let blocking = rules(&v);
    assert_eq!(
        blocking,
        vec![
            (Rule::RawColor, 2),
            (Rule::RawColor, 3),
            (Rule::RawColor, 4),
            (Rule::FontFamily, 5),
            (Rule::OffScale, 6),
            (Rule::OffScale, 7)
        ],
        "{v:#?}"
    );
    let warn = v
        .iter()
        .find(|x| x.severity == Severity::Warning)
        .expect("16px is on-scale: warning");
    assert_eq!((warn.rule, warn.line), (Rule::OffScale, 6));
}

#[test]
fn token_package_may_hold_literals() {
    let src = ":root {\n  --color-accent: #f2542d;\n}\n";
    assert!(check("packages/cinnabar-tokens/tokens.css", src).is_empty());
    assert_eq!(rules(&check("apps/web/app/x.css", src)), vec![(Rule::RawColor, 2)]);
}

#[test]
fn escape_hatch_needs_a_reason_and_stays_visible() {
    let waived =
        ".a {\n  /* cinnabar-allow: raw-color brand partner logo requires exact color */\n  color: #123456;\n}\n";
    let v = check("apps/web/x.css", waived);
    assert_eq!(v.len(), 1);
    assert!(!v[0].blocking());
    assert_eq!(v[0].allowed.as_deref(), Some("brand partner logo requires exact color"));

    let no_reason = ".a {\n  /* cinnabar-allow: raw-color */\n  color: #123456;\n}\n";
    assert!(
        check("apps/web/x.css", no_reason)[0].blocking(),
        "a waiver without a reason is ignored"
    );

    let jsx = "export const A = () => (\n  <div>\n    {/* cinnabar-allow: raw-element third-party widget */}\n    <button>x</button>\n  </div>\n);\n";
    let v = check("apps/web/j.tsx", jsx);
    assert_eq!(
        v[0].allowed.as_deref(),
        Some("third-party widget"),
        "JSX comment closers are stripped"
    );

    let wrong_rule = "// cinnabar-allow: font-family legacy\nconst c = \"#123456\";\n";
    assert!(
        check("apps/web/x.ts", wrong_rule)[0].blocking(),
        "a waiver only covers its own rule"
    );
}

#[test]
fn violations_serialise_for_events() {
    let v = check("apps/web/x.css", ".a { color: #fff; }\n");
    let json = serde_json::to_value(&v[0]).unwrap();
    assert_eq!(json["rule"], "raw-color");
    assert_eq!(json["severity"], "error");
    assert_eq!(json["line"], 1);
}
