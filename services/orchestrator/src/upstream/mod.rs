//! Bidirectional upstream sync engine (PLAN.md §8).
//!
//! **Promote** (a push to `refs/tandem/milestones/<name>`):
//! 1. mint an ephemeral credential
//! 2. push the milestone commit to `tandem/<name>` upstream (Tandem's own
//!    branch, so it may be force-updated; the default branch never is)
//! 3. open or update the PR/MR, or fast-forward the target with
//!    `promote_policy = direct_ff`
//! 4. post the gates (Cinnabar compliance, merge-queue verification) as
//!    check runs / commit statuses
//!
//! **Inbound** (a verified provider push webhook):
//! 1. fetch into `refs/tandem/upstream/<link>/<branch>`
//! 2. classify the commits Tandem doesn't have. Commits carrying a
//!    `Tandem-Origin: <seq>` trailer are ours, and so are provider merge
//!    commits whose parents are all known. If nothing foreign remains, the
//!    push is an echo of our own promotion and is ignored (loop prevention).
//! 3. otherwise queue the upstream ref through the normal merge queue:
//!    compliance, then AST merge, then sandbox verification.

pub mod provider;

use std::{path::PathBuf, sync::Arc, time::Duration};

use anyhow::Context;
use axum::{
    body::Bytes,
    extract::{Path, State},
    http::{HeaderMap, StatusCode},
};
use cinnabar_compliance::{Policy, check_file};
use serde_json::{Value, json};
use tandem_pg::Pool;

use crate::git::Git;
use provider::{Gate, GateState, Link, Provider};

pub const ORIGIN_TRAILER: &str = "Tandem-Origin:";

pub struct Config {
    pub repo_root: PathBuf,
    pub git_owner: Option<(u32, u32)>,
    pub poll: Duration,
}

/// git with an auth header for one remote call, passed through GIT_CONFIG_*
/// environment variables so the token never appears in argv (`ps`).
fn with_auth(git: &Git, header: Option<&str>, args: &[&str]) -> tokio::process::Command {
    let mut cmd = git.command();
    if let Some(h) = header {
        cmd.env("GIT_CONFIG_COUNT", "1")
            .env("GIT_CONFIG_KEY_0", "http.extraHeader")
            .env("GIT_CONFIG_VALUE_0", h);
    }
    cmd.args(args);
    cmd
}

async fn run_ok(mut cmd: tokio::process::Command, what: &str) -> anyhow::Result<String> {
    let out = cmd.output().await.with_context(|| what.to_string())?;
    if !out.status.success() {
        anyhow::bail!("{what} failed: {}", String::from_utf8_lossy(&out.stderr).trim());
    }
    Ok(String::from_utf8_lossy(&out.stdout).trim().to_string())
}

/// Milestone names become branch names: keep them boring.
pub fn milestone_branch(milestone: &str) -> anyhow::Result<String> {
    let ok = !milestone.is_empty()
        && milestone.len() <= 100
        && milestone
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || b"._-/".contains(&c))
        && !milestone.contains("..")
        && !milestone.starts_with('/')
        && !milestone.ends_with('/');
    anyhow::ensure!(ok, "invalid milestone name {milestone:?}");
    Ok(format!("tandem/{milestone}"))
}

// ── Loop prevention ────────────────────────────────────────────────────

#[derive(Debug, Default, PartialEq, Eq, serde::Serialize)]
pub struct Classification {
    /// Commits with a Tandem-Origin trailer.
    pub ours: Vec<String>,
    /// Provider-made merges whose parents are all known.
    pub echo_merges: Vec<String>,
    /// Everything else: real upstream work.
    pub foreign: Vec<String>,
}

impl Classification {
    pub fn is_echo(&self) -> bool {
        self.foreign.is_empty()
    }
}

pub fn has_origin_trailer(message: &str) -> bool {
    message.lines().any(|l| {
        l.strip_prefix(ORIGIN_TRAILER)
            .is_some_and(|rest| !rest.trim().is_empty() && rest.trim().bytes().all(|c| c.is_ascii_digit()))
    })
}

/// Classifies the commits reachable from `sha` but not from `known` (Tandem's target branch).
pub async fn classify(git: &Git, sha: &str, known: &str) -> anyhow::Result<Classification> {
    let listing = git
        .ok(&[
            "rev-list",
            "--topo-order",
            "--reverse",
            "--parents",
            sha,
            "--not",
            known,
        ])
        .await?;
    let mut c = Classification::default();
    let mut ours_or_echo: std::collections::HashSet<String> = std::collections::HashSet::new();
    for line in listing.lines() {
        let mut ids = line.split_whitespace();
        let Some(commit) = ids.next().map(str::to_string) else {
            continue;
        };
        let parents: Vec<&str> = ids.collect();
        let message = git.ok(&["log", "-1", "--format=%B", &commit]).await?;
        if has_origin_trailer(&message) {
            ours_or_echo.insert(commit.clone());
            c.ours.push(commit);
            continue;
        }
        let mut all_known = parents.len() > 1;
        for p in &parents {
            if !(ours_or_echo.contains(*p) || git.is_ancestor(p, known).await?) {
                all_known = false;
            }
        }
        if all_known {
            ours_or_echo.insert(commit.clone());
            c.echo_merges.push(commit);
        } else {
            c.foreign.push(commit);
        }
    }
    Ok(c)
}

// ── Gates ──────────────────────────────────────────────────────────────

pub async fn compliance_gate(git: &Git, sha: &str) -> anyhow::Result<Gate> {
    let files = git.ok(&["ls-tree", "-r", "--name-only", sha]).await?;
    let policy = Policy::default();
    let (mut blocking, mut scanned) = (0, 0);
    for path in files.lines().filter(|p| {
        p.rsplit_once('.')
            .is_some_and(|(_, e)| ["tsx", "jsx", "ts", "mts", "cts", "css"].contains(&e))
            && !p.ends_with(".d.ts")
            && !p.contains("node_modules/")
    }) {
        if let Some(src) = git.blob(sha, path).await? {
            scanned += 1;
            blocking += check_file(path, &src, &policy).iter().filter(|v| v.blocking()).count();
        }
    }
    Ok(Gate {
        name: "cinnabar-compliance".into(),
        state: if blocking == 0 {
            GateState::Success
        } else {
            GateState::Failure
        },
        summary: format!("{scanned} files scanned, {blocking} blocking design-system violations"),
    })
}

async fn queue_gate(pool: &Pool, repo_id: &str, sha: &str) -> anyhow::Result<Gate> {
    let row = pool
        .get()
        .await?
        .query_opt(
            "SELECT id, result::text FROM merge_request
             WHERE repo_id = $1::text::uuid AND status = 'merged' AND result->>'merge_commit' = $2
             ORDER BY id DESC LIMIT 1",
            &[&repo_id, &sha],
        )
        .await?;
    Ok(match row {
        Some(r) => {
            let id: i64 = r.get(0);
            let result: Value = serde_json::from_str(&r.get::<_, String>(1)).unwrap_or(Value::Null);
            let skipped = result
                .get("verification_skipped")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            Gate {
                name: "merge-queue".into(),
                state: if skipped {
                    GateState::Neutral
                } else {
                    GateState::Success
                },
                summary: if skipped {
                    format!("merged by the Tandem merge queue (#{id}); sandbox verification was skipped")
                } else {
                    format!(
                        "merged by the Tandem merge queue (#{id}): compliance, AST merge and sandbox verification passed"
                    )
                },
            }
        }
        None => Gate {
            name: "merge-queue".into(),
            state: GateState::Neutral,
            summary: "this commit was not produced by the Tandem merge queue".into(),
        },
    })
}

// ── Worker ─────────────────────────────────────────────────────────────

struct Job {
    id: i64,
    kind: String,
    milestone: Option<String>,
    sha: String,
    workspace_slug: String,
    repo_id: String,
    repo_name: String,
    link: Link,
}

pub async fn run(cfg: Config, pool: Pool) -> anyhow::Result<()> {
    tracing::info!("upstream sync worker started");
    loop {
        match claim(&pool).await {
            Ok(Some(job)) => {
                let (status, result) = match process(&cfg, &pool, &job).await {
                    Ok(r) => r,
                    Err(err) => {
                        tracing::error!(id = job.id, error = %format!("{err:#}"), "upstream job failed");
                        ("failed", json!({ "error": format!("{err:#}") }))
                    }
                };
                let res = pool
                    .get()
                    .await?
                    .query(
                        "SELECT tandem_upstream_finish($1, $2::text::upstream_job_status, $3::text::jsonb)",
                        &[&job.id, &status, &result.to_string()],
                    )
                    .await;
                match res {
                    Ok(_) => tracing::info!(id = job.id, kind = %job.kind, status, "upstream job finished"),
                    Err(err) => tracing::error!(id = job.id, error = %err, "recording upstream job outcome"),
                }
            }
            Ok(None) => tokio::time::sleep(cfg.poll).await,
            Err(err) => {
                tracing::warn!(error = %format!("{err:#}"), "claiming upstream job");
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
            "SELECT id, kind, milestone, sha, workspace_slug, repo_id::text, repo_name, link_id::text, provider,
                    api_base_url, git_url, remote_path, credential_ref, target_branch, promote_policy, last_upstream_sha
             FROM tandem_upstream_claim()",
            &[],
        )
        .await?;
    Ok(row.map(|r| Job {
        id: r.get(0),
        kind: r.get(1),
        milestone: r.get(2),
        sha: r.get(3),
        workspace_slug: r.get(4),
        repo_id: r.get(5),
        repo_name: r.get(6),
        link: Link {
            id: r.get(7),
            provider: r.get(8),
            api_base_url: r.get(9),
            git_url: r.get(10),
            remote_path: r.get(11),
            credential_ref: r.get(12),
            target_branch: r.get(13),
            promote_policy: r.get(14),
            last_upstream_sha: r.get(15),
        },
    }))
}

async fn process(cfg: &Config, pool: &Pool, job: &Job) -> anyhow::Result<(&'static str, Value)> {
    let git = Git::new(
        cfg.repo_root
            .join(&job.workspace_slug)
            .join(format!("{}.git", job.repo_name)),
        cfg.git_owner,
    );
    let provider = Provider::for_link(&job.link, |k| std::env::var(k).ok())?;
    match job.kind.as_str() {
        "promote" => {
            let gates = vec![
                compliance_gate(&git, &job.sha).await?,
                queue_gate(pool, &job.repo_id, &job.sha).await?,
            ];
            let milestone = job.milestone.as_deref().context("promote job without milestone")?;
            let outcome = promote(&git, &provider, &job.link, milestone, &job.sha, &gates).await?;
            Ok(("done", outcome))
        }
        "inbound" => {
            let (status, outcome) = inbound(&git, &provider, &job.link, &job.sha).await?;
            if let Some(sha) = outcome.get("enqueue_sha").and_then(Value::as_str) {
                let r = outcome["ref"].as_str().unwrap_or_default();
                pool.get()
                    .await?
                    .query(
                        "SELECT tandem_upstream_enqueue_merge($1::text::uuid, $2, $3)",
                        &[&job.link.id, &r, &sha],
                    )
                    .await?;
            }
            pool.get()
                .await?
                .query(
                    "UPDATE upstream_link SET last_upstream_sha = $2 WHERE id = $1::text::uuid",
                    &[&job.link.id, &job.sha],
                )
                .await?;
            Ok((status, outcome))
        }
        other => anyhow::bail!("unknown upstream job kind {other}"),
    }
}

/// Pushes, opens/updates the change request (or fast-forwards) and posts gates.
pub async fn promote(
    git: &Git,
    provider: &Provider,
    link: &Link,
    milestone: &str,
    sha: &str,
    gates: &[Gate],
) -> anyhow::Result<Value> {
    let branch = milestone_branch(milestone)?;
    let token = provider.mint().await?;
    let header = provider.git_auth_header(&token);
    run_ok(
        with_auth(
            git,
            Some(&header),
            &[
                "push",
                "--porcelain",
                &link.git_url,
                &format!("+{sha}:refs/heads/{branch}"),
            ],
        ),
        "pushing milestone branch upstream",
    )
    .await?;

    let mut out = json!({ "branch": branch, "sha": sha, "gates": gates, "policy": link.promote_policy });
    if link.promote_policy == "direct_ff" {
        // Never forced: a non-fast-forward is refused upstream, and we report it.
        let refspec = format!("{sha}:refs/heads/{}", link.target_branch);
        let pushed = with_auth(git, Some(&header), &["push", "--porcelain", &link.git_url, &refspec])
            .output()
            .await?;
        out["fast_forwarded"] = json!(pushed.status.success());
        if !pushed.status.success() {
            out["fast_forward_error"] = json!(String::from_utf8_lossy(&pushed.stderr).trim());
        }
    } else {
        let title = format!("Tandem milestone {milestone}");
        let rows: String = gates
            .iter()
            .map(|g| format!("| `tandem/{}` | {:?} | {} |\n", g.name, g.state, g.summary))
            .collect();
        let body = format!(
            "Promoted from Tandem milestone `{milestone}` at `{sha}`.\n\n| Gate | Result | Detail |\n|---|---|---|\n{rows}\n\
             Commits integrated by Tandem carry a `{ORIGIN_TRAILER} <seq>` trailer; when this lands upstream, \
             Tandem's inbound sync recognises it and won't import it again.\n"
        );
        let cr = provider.open_or_update(&token, &branch, &title, &body).await?;
        out["change_request"] = serde_json::to_value(&cr)?;
    }
    provider.post_gates(&token, sha, gates).await?;
    Ok(out)
}

/// Fetches the upstream push and decides whether it's foreign work or an echo.
pub async fn inbound(git: &Git, provider: &Provider, link: &Link, sha: &str) -> anyhow::Result<(&'static str, Value)> {
    let token = provider.mint().await?;
    let header = provider.git_auth_header(&token);
    let local_ref = format!("refs/tandem/upstream/{}/{}", link.id, link.target_branch);
    run_ok(
        with_auth(
            git,
            Some(&header),
            &[
                "fetch",
                "--no-tags",
                &link.git_url,
                &format!("+refs/heads/{}:{local_ref}", link.target_branch),
            ],
        ),
        "fetching upstream",
    )
    .await?;
    let fetched = git
        .commit_of(&local_ref)
        .await?
        .context("upstream ref missing after fetch")?;
    git.commit_of(sha)
        .await?
        .with_context(|| format!("webhook commit {sha} not present after fetch"))?;

    let known = format!("refs/heads/{}", link.target_branch);
    let class = match git.commit_of(&known).await? {
        Some(_) => classify(git, &fetched, &known).await?,
        None => Classification {
            foreign: vec![fetched.clone()],
            ..Default::default()
        },
    };
    let summary = json!({ "fetched": fetched, "ref": local_ref, "classification": class });
    if class.is_echo() {
        return Ok(("ignored", summary));
    }
    let mut out = summary;
    out["enqueue_sha"] = json!(fetched);
    Ok(("done", out))
}

// ── Webhook endpoint ───────────────────────────────────────────────────

#[derive(Clone)]
pub struct WebhookState {
    pub pool: Option<Pool>,
}

/// POST /webhooks/upstream/{link_id}: verified provider pushes to the link's
/// target branch become `inbound` jobs. Unknown links and bad signatures get
/// 404/401 without detail.
pub async fn webhook(
    State(state): State<Arc<WebhookState>>,
    Path(link_id): Path<String>,
    headers: HeaderMap,
    body: Bytes,
) -> (StatusCode, &'static str) {
    let Some(pool) = &state.pool else {
        return (StatusCode::SERVICE_UNAVAILABLE, "upstream sync disabled\n");
    };
    let result: anyhow::Result<(StatusCode, &'static str)> = async {
        let client = pool.get().await?;
        let Some(r) = client
            .query_opt(
                "SELECT id::text, provider, api_base_url, git_url, remote_path, credential_ref, target_branch, promote_policy,
                        last_upstream_sha FROM upstream_link WHERE id::text = $1",
                &[&link_id],
            )
            .await?
        else {
            return Ok((StatusCode::NOT_FOUND, "unknown link\n"));
        };
        let link = Link {
            id: r.get(0),
            provider: r.get(1),
            api_base_url: r.get(2),
            git_url: r.get(3),
            remote_path: r.get(4),
            credential_ref: r.get(5),
            target_branch: r.get(6),
            promote_policy: r.get(7),
            last_upstream_sha: r.get(8),
        };
        let provider = Provider::for_link(&link, |k| std::env::var(k).ok())?;
        let header = |name: &str| headers.get(name).and_then(|v| v.to_str().ok()).map(str::to_string);
        let push = match provider.verify_webhook(header, &body) {
            Ok(Some(p)) => p,
            Ok(None) => return Ok((StatusCode::NO_CONTENT, "")),
            Err(err) => {
                tracing::warn!(link = %link.id, error = %err, "rejected upstream webhook");
                return Ok((StatusCode::UNAUTHORIZED, "invalid signature\n"));
            }
        };
        if push.git_ref != format!("refs/heads/{}", link.target_branch) || push.after.bytes().all(|c| c == b'0') {
            return Ok((StatusCode::NO_CONTENT, ""));
        }
        client
            .query(
                "SELECT tandem_upstream_webhook($1::text::uuid, $2, $3)",
                &[&link.id, &push.delivery_id, &push.after],
            )
            .await?;
        Ok((StatusCode::ACCEPTED, "queued\n"))
    }
    .await;
    result.unwrap_or_else(|err| {
        tracing::error!(error = %format!("{err:#}"), "upstream webhook failed");
        (StatusCode::INTERNAL_SERVER_ERROR, "error\n")
    })
}
