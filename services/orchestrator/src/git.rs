//! Thin async wrapper over `git` for one bare repo. When TANDEM_GIT_UID/GID
//! are set (the worker runs as root locally, to reach the Docker socket),
//! every git process drops to the repo owner, so new objects and refs stay
//! writable by git-http.

use std::{path::PathBuf, process::Output};

use anyhow::{Context, bail};
use tokio::process::Command;

#[derive(Clone)]
pub struct Git {
    dir: PathBuf,
    owner: Option<(u32, u32)>,
}

impl Git {
    pub fn new(dir: PathBuf, owner: Option<(u32, u32)>) -> Self {
        Self { dir, owner }
    }

    pub fn command(&self) -> Command {
        let mut c = Command::new("git");
        c.arg("-C")
            .arg(&self.dir)
            .env("HOME", "/tmp")
            .env("GIT_TERMINAL_PROMPT", "0");
        if let Some((uid, gid)) = self.owner {
            c.uid(uid).gid(gid);
        }
        c
    }

    pub async fn output(&self, args: &[&str]) -> anyhow::Result<Output> {
        self.command()
            .args(args)
            .output()
            .await
            .with_context(|| format!("running git {}", args.join(" ")))
    }

    /// stdout of a command that must succeed.
    pub async fn ok(&self, args: &[&str]) -> anyhow::Result<String> {
        let out = self.output(args).await?;
        if !out.status.success() {
            bail!(
                "git {} failed: {}",
                args.join(" "),
                String::from_utf8_lossy(&out.stderr).trim()
            );
        }
        Ok(String::from_utf8_lossy(&out.stdout).trim_end().to_string())
    }

    pub async fn commit_of(&self, rev: &str) -> anyhow::Result<Option<String>> {
        let out = self
            .output(&["rev-parse", "--verify", "--quiet", &format!("{rev}^{{commit}}")])
            .await?;
        Ok(out
            .status
            .success()
            .then(|| String::from_utf8_lossy(&out.stdout).trim().to_string()))
    }

    pub async fn is_ancestor(&self, a: &str, b: &str) -> anyhow::Result<bool> {
        Ok(self
            .output(&["merge-base", "--is-ancestor", a, b])
            .await?
            .status
            .success())
    }

    /// File contents at `rev`, or None if the path doesn't exist there.
    pub async fn blob(&self, rev: &str, path: &str) -> anyhow::Result<Option<String>> {
        let out = self.output(&["cat-file", "-p", &format!("{rev}:{path}")]).await?;
        Ok(out
            .status
            .success()
            .then(|| String::from_utf8_lossy(&out.stdout).into_owned()))
    }
}
