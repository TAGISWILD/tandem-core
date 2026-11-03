//! Dogfood: Tandem's own UI must pass its own gate.

use std::{fs, path::Path};

use cinnabar_compliance::{Policy, check_file};

fn scan(root: &Path, rel: &str, out: &mut Vec<String>) {
    let abs = root.join(rel);
    if abs.is_dir() {
        for e in fs::read_dir(&abs).unwrap() {
            let name = e.unwrap().file_name().into_string().unwrap();
            if ["node_modules", ".next", "dist", "test"].contains(&name.as_str()) {
                continue;
            }
            scan(root, &format!("{rel}/{name}"), out);
        }
    } else if ["tsx", "ts", "css"].iter().any(|e| rel.ends_with(&format!(".{e}"))) && !rel.ends_with(".d.ts") {
        let src = fs::read_to_string(&abs).unwrap();
        for v in check_file(rel, &src, &Policy::default()) {
            if v.blocking() {
                out.push(format!(
                    "{}:{}:{} [{}] {}",
                    v.file,
                    v.line,
                    v.column,
                    v.rule.name(),
                    v.message
                ));
            }
        }
    }
}

#[test]
fn web_app_and_cinnabar_ui_are_compliant() {
    let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
    let mut errors = Vec::new();
    for dir in [
        "apps/web/app",
        "apps/web/lib",
        "packages/cinnabar-ui/src",
        "packages/cinnabar-tokens",
    ] {
        scan(&root, dir, &mut errors);
    }
    assert!(errors.is_empty(), "compliance errors:\n{}", errors.join("\n"));
}
