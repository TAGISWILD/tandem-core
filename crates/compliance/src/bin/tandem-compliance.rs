//! Pre-merge Cinnabar compliance gate.
//!
//!   tandem-compliance [check] [--root DIR] [--json] [--emit-events] <path>...
//!
//! The merge-queue worker links the library directly; this CLI is for local
//! runs and CI.
//!
//! Paths are files or directories, relative to --root (default: cwd).
//! node_modules, .next, dist, target and generated files are skipped. Exits 1
//! if any unwaived error remains.
//!
//! With --emit-events, every finding (waived ones included, so escape-hatch
//! use is auditable) is appended to the event store as `compliance.violation`
//! on stream `repo:<repo>/compliance`, through `tandem_append_event` under
//! RLS. Needs DATABASE_URL (a tandem_app login), TANDEM_WORKSPACE_ID,
//! TANDEM_PRINCIPAL_ID and TANDEM_REPO_ID; TANDEM_COMMIT is optional.

use std::{
    env, fs,
    path::{Path, PathBuf},
    process::ExitCode,
};

use anyhow::Context;
use cinnabar_compliance::{Policy, Violation, check_file};

const SKIP_DIRS: &[&str] = &["node_modules", ".next", "dist", "target", ".git", ".worktrees"];
const EXTENSIONS: &[&str] = &["tsx", "jsx", "ts", "mts", "cts", "css"];

fn collect(root: &Path, rel: &Path, out: &mut Vec<PathBuf>) -> anyhow::Result<()> {
    let abs = root.join(rel);
    if abs.is_dir() {
        for entry in fs::read_dir(&abs).with_context(|| format!("reading {}", abs.display()))? {
            let entry = entry?;
            let name = entry.file_name();
            if SKIP_DIRS.iter().any(|d| name == *d) {
                continue;
            }
            collect(root, &rel.join(&name), out)?;
        }
    } else if rel
        .extension()
        .and_then(|e| e.to_str())
        .is_some_and(|e| EXTENSIONS.contains(&e))
        && !rel.to_string_lossy().ends_with(".d.ts")
    {
        out.push(rel.to_path_buf());
    }
    Ok(())
}

async fn emit(violations: &[Violation]) -> anyhow::Result<usize> {
    let var = |k: &str| env::var(k).with_context(|| format!("{k} is required with --emit-events"));
    let (url, ws, principal, repo) = (
        var("DATABASE_URL")?,
        var("TANDEM_WORKSPACE_ID")?,
        var("TANDEM_PRINCIPAL_ID")?,
        var("TANDEM_REPO_ID")?,
    );
    let commit = env::var("TANDEM_COMMIT").ok();
    let pool = tandem_pg::pool(&url)?;
    let mut client = pool.get().await?;
    let tx = client.transaction().await?;
    tandem_pg::set_context(&tx, &ws, &principal).await?;
    let stream = format!("repo:{repo}/compliance");
    for v in violations {
        let payload = serde_json::json!({
            "repo_id": repo,
            "commit": commit,
            "violation": v,
        });
        tx.query(
            "SELECT * FROM tandem_append_event($1, NULL, 'compliance.violation', $2::text::jsonb)",
            &[&stream, &payload.to_string()],
        )
        .await?;
    }
    tx.commit().await?;
    Ok(violations.len())
}

#[tokio::main(flavor = "current_thread")]
async fn main() -> ExitCode {
    match run().await {
        Ok(code) => code,
        Err(err) => {
            eprintln!("tandem-compliance: {err:#}");
            ExitCode::from(2)
        }
    }
}

async fn run() -> anyhow::Result<ExitCode> {
    let mut args = env::args().skip(1);
    let (mut root, mut json, mut events, mut paths) = (PathBuf::from("."), false, false, Vec::new());
    while let Some(a) = args.next() {
        match a.as_str() {
            "check" => {} // `tandem-compliance check <paths>`
            "--root" => root = PathBuf::from(args.next().context("--root needs a directory")?),
            "--json" => json = true,
            "--emit-events" => events = true,
            _ => paths.push(PathBuf::from(a)),
        }
    }
    if paths.is_empty() {
        anyhow::bail!("usage: tandem-compliance [--root DIR] [--json] [--emit-events] <path>...");
    }

    let mut files = Vec::new();
    for p in &paths {
        collect(&root, p, &mut files)?;
    }
    files.sort();
    let policy = Policy::default();
    let mut all = Vec::new();
    for f in &files {
        let src = fs::read_to_string(root.join(f)).with_context(|| format!("reading {}", f.display()))?;
        let rel = f.to_string_lossy().replace('\\', "/");
        let rel = rel.trim_start_matches("./");
        all.extend(check_file(rel, &src, &policy));
    }

    let blocking = all.iter().filter(|v| v.blocking()).count();
    if json {
        println!("{}", serde_json::to_string_pretty(&all)?);
    } else {
        for v in &all {
            let tag = match (v.blocking(), &v.allowed) {
                (_, Some(reason)) => format!("allowed ({reason})"),
                (true, None) => "error".into(),
                (false, None) => "warning".into(),
            };
            println!(
                "{}:{}:{}: {} [{}] {}",
                v.file,
                v.line,
                v.column,
                tag,
                v.rule.name(),
                v.message
            );
        }
        eprintln!(
            "tandem-compliance: {} files, {} findings, {} blocking",
            files.len(),
            all.len(),
            blocking
        );
    }
    if events && !all.is_empty() {
        let n = emit(&all).await?;
        eprintln!("tandem-compliance: emitted {n} compliance.violation events");
    }
    Ok(if blocking > 0 {
        ExitCode::from(1)
    } else {
        ExitCode::SUCCESS
    })
}
