//! Sequential merge-queue worker (PLAN.md Phase 7).
//!
//! For each claimed job (an agent's push to refs/tandem/agents/*), in order:
//!
//! 1. **Compliance:** the Cinnabar gate runs on every TSX/TS/CSS file the
//!    candidate changes relative to its merge base with the target. Any
//!    blocking finding rejects the job. Each finding is emitted as a
//!    `compliance.violation` event naming the pushing agent, so it can fix
//!    and re-push.
//! 2. **Merge:** fast-forward if possible. Otherwise `git merge-tree` runs in
//!    the bare repo, whose `merge=tandem` attributes route TS/Python files
//!    through the entity-level `tandem-merge` driver. On conflict, the engine
//!    re-runs per path to report entity keys (`merge.conflict`).
//! 3. **Verify:** the merged commit, which is exactly what would land, is
//!    type-checked and tested in the sandbox (`verification.*` events). The
//!    genesis `.gitattributes` rule is checked too.
//! 4. **Advance:** `git update-ref <target> <new> <old>` as a compare-and-swap.
//!    If the target moved meanwhile, the job is requeued (max 3 attempts).

use std::{path::PathBuf, time::Duration};

use anyhow::Context;
use cinnabar_compliance::{Policy, Violation, check_file};
use serde_json::{Value, json};
use tandem_pg::Pool;

use crate::{git::Git, sandbox::Sandbox};

const GATED_EXTENSIONS: &[&str] = &["tsx", "jsx", "ts", "mts", "cts", "css"];
const AUTHOR: (&str, &str) = ("Tandem merge queue", "merge-queue@tandem.invalid");

pub struct Config {
    pub database_url: String,
    pub repo_root: PathBuf,
    pub git_owner: Option<(u32, u32)>,
    pub sandbox: Sandbox,
    pub poll: Duration,
}

impl Config {
    pub fn from_env(database_url: String) -> anyhow::Result<Self> {
        let num = |k: &str| std::env::var(k).ok().map(|v| v.parse::<u32>()).transpose();
        let git_owner = match (num("TANDEM_GIT_UID")?, num("TANDEM_GIT_GID")?) {
            (Some(u), Some(g)) => Some((u, g)),
            (Some(u), None) => Some((u, u)),
            _ => None,
        };
        Ok(Self {
            database_url,
            repo_root: PathBuf::from(std::env::var("TANDEM_REPO_ROOT").unwrap_or_else(|_| "/data/repos".into())),
            git_owner,
            sandbox: Sandbox::from_env(),
            poll: Duration::from_millis(500),
        })
    }
}

#[derive(Debug)]
struct Job {
    id: i64,
    workspace_id: String,
    workspace_slug: String,
    repo_id: String,
    repo_name: String,
    git_ref: String,
    sha: String,
    target_ref: String,
    principal_id: String,
    queued_seq: Option<i64>,
}

enum Outcome {
    Finished(&'static str, Value),
    Requeue(String),
}

pub async fn run(cfg: Config) -> anyhow::Result<()> {
    let pool = tandem_pg::pool(&cfg.database_url)?;
    let recovered: i32 = pool
        .get()
        .await?
        .query_one("SELECT tandem_merge_recover()", &[])
        .await?
        .get(0);
    tracing::info!(recovered, sandbox = ?cfg.sandbox, "merge queue worker started");

    loop {
        match claim(&pool).await {
            Ok(Some(job)) => {
                tracing::info!(id = job.id, git_ref = %job.git_ref, sha = %job.sha, "processing merge request");
                let outcome = match process(&cfg, &pool, &job).await {
                    Ok(o) => o,
                    Err(err) => {
                        tracing::error!(id = job.id, error = %format!("{err:#}"), "merge request failed");
                        Outcome::Finished("failed", json!({ "error": format!("{err:#}") }))
                    }
                };
                if let Err(err) = settle(&pool, &job, outcome).await {
                    tracing::error!(id = job.id, error = %format!("{err:#}"), "could not record outcome");
                }
            }
            Ok(None) => tokio::time::sleep(cfg.poll).await,
            Err(err) => {
                tracing::warn!(error = %format!("{err:#}"), "claiming from the merge queue");
                tokio::time::sleep(Duration::from_secs(5)).await;
            }
        }
    }
}

async fn claim(pool: &Pool) -> anyhow::Result<Option<Job>> {
    let row = pool
        .get()
        .await?
        .query_opt(
            "SELECT id, workspace_id::text, workspace_slug, repo_id::text, repo_name, ref, sha, target_ref,
                    principal_id::text, queued_seq FROM tandem_merge_claim()",
            &[],
        )
        .await?;
    Ok(row.map(|r| Job {
        id: r.get(0),
        workspace_id: r.get(1),
        workspace_slug: r.get(2),
        repo_id: r.get(3),
        repo_name: r.get(4),
        git_ref: r.get(5),
        sha: r.get(6),
        target_ref: r.get(7),
        principal_id: r.get(8),
        queued_seq: r.get(9),
    }))
}

async fn settle(pool: &Pool, job: &Job, outcome: Outcome) -> anyhow::Result<()> {
    let client = pool.get().await?;
    match outcome {
        Outcome::Finished(status, result) => {
            client
                .query(
                    "SELECT tandem_merge_finish($1, $2::text::merge_status, $3::text::jsonb)",
                    &[&job.id, &status, &result.to_string()],
                )
                .await?;
            tracing::info!(id = job.id, status, "merge request finished");
        }
        Outcome::Requeue(reason) => {
            client
                .query("SELECT tandem_merge_requeue($1, $2)", &[&job.id, &reason])
                .await?;
            tracing::info!(id = job.id, reason, "merge request requeued");
        }
    }
    Ok(())
}

async fn event(pool: &Pool, job: &Job, stream_suffix: &str, kind: &str, mut payload: Value) -> anyhow::Result<()> {
    if let Value::Object(map) = &mut payload {
        map.insert("merge_request_id".into(), json!(job.id));
        map.insert("repo_id".into(), json!(job.repo_id));
        map.insert("ref".into(), json!(job.git_ref));
        map.insert("sha".into(), json!(job.sha));
        map.insert("principal_id".into(), json!(job.principal_id));
    }
    pool.get()
        .await?
        .query(
            "SELECT tandem_worker_event($1::text::uuid, $2, $3, $4::text::jsonb)",
            &[
                &job.workspace_id,
                &format!("repo:{}/{stream_suffix}", job.repo_id),
                &kind,
                &payload.to_string(),
            ],
        )
        .await?;
    Ok(())
}

async fn process(cfg: &Config, pool: &Pool, job: &Job) -> anyhow::Result<Outcome> {
    let dir = cfg
        .repo_root
        .join(&job.workspace_slug)
        .join(format!("{}.git", job.repo_name));
    let git = Git::new(dir, cfg.git_owner);

    // The ref may have moved since enqueue (a newer push supersedes the job);
    // always process the exact pushed sha.
    git.commit_of(&job.sha)
        .await?
        .with_context(|| format!("pushed commit {} not found in repo", job.sha))?;
    let target = git.commit_of(&job.target_ref).await?;
    let base = match &target {
        Some(t) => Some(git.ok(&["merge-base", t, &job.sha]).await?),
        None => None,
    };

    // 1. Compliance on the candidate's changes.
    let violations = compliance(&git, base.as_deref(), &job.sha).await?;
    let blocking = violations.iter().filter(|v| v.blocking()).count();
    for v in &violations {
        event(
            pool,
            job,
            "compliance",
            "compliance.violation",
            json!({ "violation": v }),
        )
        .await?;
    }
    if blocking > 0 {
        return Ok(Outcome::Finished(
            "rejected_compliance",
            json!({ "stage": "compliance", "blocking": blocking, "findings": violations.len() }),
        ));
    }

    // 2. 3-way merge. Even when a fast-forward is possible a merge commit is
    // made, so every integrated change carries a `Tandem-Origin` trailer that
    // upstream sync uses for loop prevention (PLAN.md §8).
    let (commit, fast_forward) = match &target {
        None => (job.sha.clone(), true),
        Some(t) if git.is_ancestor(&job.sha, t).await? => {
            return Ok(Outcome::Finished(
                "merged",
                json!({ "stage": "merge", "noop": true, "merge_commit": t, "reason": "already contained in target" }),
            ));
        }
        Some(t) if git.is_ancestor(t, &job.sha).await? => {
            let tree = git.ok(&["rev-parse", &format!("{}^{{tree}}", job.sha)]).await?;
            (commit_merge(&git, &tree, t, job).await?, true)
        }
        Some(t) => match merge_tree(&git, t, &job.sha).await? {
            Ok(tree) => (commit_merge(&git, &tree, t, job).await?, false),
            Err(paths) => {
                let conflicts = describe_conflicts(&git, base.as_deref(), t, &job.sha, &paths).await?;
                return Ok(Outcome::Finished(
                    "conflict",
                    json!({ "stage": "merge", "paths": paths, "conflicts": conflicts }),
                ));
            }
        },
    };

    // 3. Verify exactly what would land.
    if !genesis_attributes_ok(&git, &commit).await? {
        return Ok(Outcome::Finished(
            "rejected_verify",
            json!({ "stage": "policy", "error": "root .gitattributes must contain `* text=auto eol=lf` (PLAN.md §7)" }),
        ));
    }
    event(
        pool,
        job,
        "verify",
        "verification.started",
        json!({ "commit_sha": commit, "gates": ["sandbox"] }),
    )
    .await?;
    let verdict = cfg
        .sandbox
        .verify(&git, &commit, &format!("{}-{}", job.id, &commit[..12]))
        .await?;
    let kind = if verdict.passed {
        "verification.passed"
    } else {
        "verification.failed"
    };
    event(
        pool,
        job,
        "verify",
        kind,
        json!({ "commit_sha": commit, "verdict": verdict }),
    )
    .await?;
    if !verdict.passed {
        return Ok(Outcome::Finished(
            "rejected_verify",
            json!({ "stage": "verify", "commit": commit, "exit_code": verdict.exit_code, "timed_out": verdict.timed_out }),
        ));
    }

    // 4. Advance the target with compare-and-swap.
    let old = target.clone().unwrap_or_else(|| "0".repeat(job.sha.len()));
    let msg = format!("tandem merge queue #{}", job.id);
    let cas = git
        .output(&["update-ref", "-m", &msg, &job.target_ref, &commit, &old])
        .await?;
    if !cas.status.success() {
        return Ok(Outcome::Requeue(format!(
            "{} moved during verification",
            job.target_ref
        )));
    }
    Ok(Outcome::Finished(
        "merged",
        json!({ "stage": "advance", "merge_commit": commit, "fast_forward": fast_forward,
                "previous": target, "verification_skipped": verdict.skipped }),
    ))
}

async fn compliance(git: &Git, base: Option<&str>, sha: &str) -> anyhow::Result<Vec<Violation>> {
    let listing = match base {
        Some(b) => git.ok(&["diff", "--name-only", "--diff-filter=ACMR", b, sha]).await?,
        None => git.ok(&["ls-tree", "-r", "--name-only", sha]).await?,
    };
    let policy = Policy::default();
    let mut out = Vec::new();
    for path in listing
        .lines()
        .filter(|p| p.rsplit_once('.').is_some_and(|(_, e)| GATED_EXTENSIONS.contains(&e)) && !p.ends_with(".d.ts"))
    {
        if let Some(src) = git.blob(sha, path).await? {
            out.extend(check_file(path, &src, &policy));
        }
    }
    Ok(out)
}

/// Ok(tree) when clean, Err(conflicted paths) otherwise.
async fn merge_tree(git: &Git, ours: &str, theirs: &str) -> anyhow::Result<Result<String, Vec<String>>> {
    let out = git
        .output(&["merge-tree", "--write-tree", "--name-only", ours, theirs])
        .await?;
    let stdout = String::from_utf8_lossy(&out.stdout);
    let mut lines = stdout.lines();
    let tree = lines.next().unwrap_or_default().trim().to_string();
    match out.status.code() {
        Some(0) => Ok(Ok(tree)),
        Some(1) => Ok(Err(lines.take_while(|l| !l.is_empty()).map(str::to_string).collect())),
        _ => anyhow::bail!("git merge-tree failed: {}", String::from_utf8_lossy(&out.stderr).trim()),
    }
}

async fn commit_merge(git: &Git, tree: &str, target: &str, job: &Job) -> anyhow::Result<String> {
    let message = format!(
        "Merge {} ({}) via Tandem merge queue\n\nTandem-Merge-Request: {}\nTandem-Principal: {}\nTandem-Origin: {}\n",
        job.git_ref,
        &job.sha[..12],
        job.id,
        job.principal_id,
        job.queued_seq.unwrap_or(0)
    );
    let out = git
        .command()
        .args(["commit-tree", tree, "-p", target, "-p", &job.sha, "-m", &message])
        .env("GIT_AUTHOR_NAME", AUTHOR.0)
        .env("GIT_AUTHOR_EMAIL", AUTHOR.1)
        .env("GIT_COMMITTER_NAME", AUTHOR.0)
        .env("GIT_COMMITTER_EMAIL", AUTHOR.1)
        .output()
        .await?;
    if !out.status.success() {
        anyhow::bail!(
            "git commit-tree failed: {}",
            String::from_utf8_lossy(&out.stderr).trim()
        );
    }
    Ok(String::from_utf8_lossy(&out.stdout).trim().to_string())
}

/// Entity-level detail for conflicted paths, re-derived with the merge engine.
async fn describe_conflicts(
    git: &Git,
    base: Option<&str>,
    ours: &str,
    theirs: &str,
    paths: &[String],
) -> anyhow::Result<Vec<Value>> {
    let mut out = Vec::new();
    for path in paths {
        let blob = |rev: Option<&str>| {
            let git = git.clone();
            let path = path.clone();
            let rev = rev.map(str::to_string);
            async move {
                match rev {
                    Some(r) => git.blob(&r, &path).await.map(Option::unwrap_or_default),
                    None => Ok(String::new()),
                }
            }
        };
        let (b, o, t) = (blob(base).await?, blob(Some(ours)).await?, blob(Some(theirs)).await?);
        let outcome = merge_engine::merge(path, &b, &o, &t);
        if outcome.conflicts.is_empty() {
            out.push(json!({ "path": path, "kind": "text" }));
        }
        for c in outcome.conflicts {
            out.push(json!({ "path": path, "kind": c.kind, "entity_key": c.entity_key }));
        }
    }
    Ok(out)
}

async fn genesis_attributes_ok(git: &Git, commit: &str) -> anyhow::Result<bool> {
    Ok(git
        .blob(commit, ".gitattributes")
        .await?
        .is_some_and(|a| a.lines().any(|l| l.trim() == "* text=auto eol=lf")))
}
