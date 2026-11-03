//! `orchestrator genesis`: provisions the self-tracking `tandem` workspace
//! (PLAN.md §7).
//!
//! In one transaction, as the migration owner (`TANDEM_ADMIN_DATABASE_URL`):
//! 1. `tandem_genesis()` creates the workspace, the human owner, the `claude`
//!    and `antigravity` agents and the `tandem-core` repo row, plus an owner
//!    invite, and emits `system.genesis` (the hash-chain root).
//! 2. It mints tokens: a git:write PAT for the owner (to seed history) and
//!    agent tokens for both agents, delegated by the owner.
//!
//! Secrets go to stdout as `KEY=value` lines, meant to be redirected into a
//! git-ignored env file. The human-readable summary goes to stderr. Only
//! SHA-256 hashes of the tokens are stored.

use std::{env, io::Read};

use anyhow::{Context, bail};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use sha2::{Digest, Sha256};

const AGENT_SCOPES: &[&str] = &["git:read", "git:write", "mcp:lease", "events:read"];
const OWNER_SCOPES: &[&str] = &["git:read", "git:write", "mcp:lease", "events:read", "tokens:delegate"];

fn secret(prefix: &str) -> anyhow::Result<(String, Vec<u8>)> {
    let mut bytes = [0u8; 32];
    std::fs::File::open("/dev/urandom")?.read_exact(&mut bytes)?;
    let value = format!("{prefix}_{}", URL_SAFE_NO_PAD.encode(bytes));
    let hash = Sha256::digest(value.as_bytes()).to_vec();
    Ok((value, hash))
}

pub async fn run(mut args: impl Iterator<Item = String>) -> anyhow::Result<()> {
    let mut owner_name = None;
    while let Some(arg) = args.next() {
        match arg.as_str() {
            "--owner-name" => owner_name = args.next(),
            other => bail!("unknown argument: {other} (usage: orchestrator genesis --owner-name <name>)"),
        }
    }
    let owner_name = owner_name
        .filter(|n| !n.trim().is_empty())
        .context("--owner-name is required")?;
    let url = env::var("TANDEM_ADMIN_DATABASE_URL")
        .context("TANDEM_ADMIN_DATABASE_URL (the migration owner; Neon: direct endpoint) is not set")?;

    let pool = tandem_pg::pool(&url)?;
    let mut client = pool.get().await?;

    if let Some(row) = client
        .query_opt(
            "SELECT e.seq, encode(e.hash, 'hex') FROM event e JOIN workspace w ON w.id = e.workspace_id
             WHERE w.slug = 'tandem' AND e.type = 'system.genesis'",
            &[],
        )
        .await?
    {
        let (seq, hash): (i64, String) = (row.get(0), row.get(1));
        eprintln!("tandem: already bootstrapped (system.genesis seq {seq}, root {hash}); nothing to do");
        return Ok(());
    }

    let tx = client.transaction().await?;
    let g = tx
        .query_one(
            "SELECT workspace_id::text, owner_id::text, claude_id::text, antigravity_id::text, repo_id::text,
                    owner_invite, genesis_seq, encode(genesis_hash, 'hex')
             FROM tandem_genesis($1)",
            &[&owner_name],
        )
        .await?;
    let (ws, owner, claude, antigravity, repo): (String, String, String, String, String) =
        (g.get(0), g.get(1), g.get(2), g.get(3), g.get(4));
    let (invite, seq, root): (String, i64, String) = (g.get(5), g.get(6), g.get(7));

    let mut env_lines = vec![
        format!("TANDEM_GENESIS_WORKSPACE_ID={ws}"),
        format!("TANDEM_GENESIS_REPO_ID={repo}"),
        format!("TANDEM_GENESIS_ROOT={root}"),
        format!("TANDEM_OWNER_ID={owner}"),
        format!("TANDEM_OWNER_INVITE={invite}"),
        format!("TANDEM_CLAUDE_ID={claude}"),
        format!("TANDEM_ANTIGRAVITY_ID={antigravity}"),
    ];
    let scopes = |s: &[&str]| s.iter().map(|x| x.to_string()).collect::<Vec<_>>();
    for (var, principal, kind, prefix, sc, label) in [
        (
            "TANDEM_OWNER_TOKEN",
            &owner,
            "pat",
            "tdm_pat",
            OWNER_SCOPES,
            "genesis owner PAT",
        ),
        (
            "TANDEM_CLAUDE_TOKEN",
            &claude,
            "agent",
            "tdm_agt",
            AGENT_SCOPES,
            "claude agent",
        ),
        (
            "TANDEM_ANTIGRAVITY_TOKEN",
            &antigravity,
            "agent",
            "tdm_agt",
            AGENT_SCOPES,
            "antigravity agent",
        ),
    ] {
        let (value, hash) = secret(prefix)?;
        tx.query(
            "SELECT * FROM tandem_issue_token($1::text::uuid, $2::text::uuid, $3, $4, $5, $6::text::uuid,
                     interval '90 days', interval '30 days', NULL, $7)",
            &[&ws, principal, &kind, &hash, &scopes(sc), &owner, &label],
        )
        .await?;
        env_lines.push(format!("{var}={value}"));
    }
    tx.commit().await?;

    for line in &env_lines {
        println!("{line}");
    }
    eprintln!(
        "tandem: genesis complete\n  workspace  tandem ({ws})\n  repo       tandem-core ({repo})\n  \
         principals owner {owner_name} ({owner}), claude ({claude}), antigravity ({antigravity})\n  \
         genesis    seq {seq}, hash-chain root {root}"
    );
    Ok(())
}
