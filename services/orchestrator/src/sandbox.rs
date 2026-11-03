//! Verification sandbox (PLAN.md §4.5): type-check and test a commit in an
//! isolated, throwaway container.
//!
//! `docker` streams `git archive <commit>` into a fresh container over stdin,
//! so no host paths are shared. The container has no network by default, a
//! read-only root, a 1 GiB tmpfs, every capability dropped, no-new-privileges,
//! and CPU, memory, pid and wall-clock limits. Inside, it runs
//! `.tandem/verify.sh` if the repo has one, else `tsc --noEmit -p .` if there's
//! a tsconfig.json.
//!
//! Local-dev caveat: the worker reaches Docker through the host socket, which
//! is root-equivalent on that host. Production uses the Firecracker `untrusted`
//! tier (E2B) behind this same interface.

use std::{process::Stdio, time::Duration};

use anyhow::Context;
use serde::Serialize;
use tokio::process::Command;

use crate::git::Git;

const SCRIPT: &str = r#"set -e
mkdir -p /tmp/work && tar -x -C /tmp/work && cd /tmp/work
if [ -f .tandem/verify.sh ]; then echo "tandem-verify: sh .tandem/verify.sh"; exec sh .tandem/verify.sh
elif [ -f tsconfig.json ]; then echo "tandem-verify: tsc --noEmit -p ."; exec tsc --noEmit -p .
else echo "tandem-verify: no checks configured (.tandem/verify.sh or tsconfig.json)"; exit 78
fi"#;
/// Exit code meaning "nothing to verify" (EX_CONFIG).
const NOTHING_TO_RUN: i32 = 78;
const OUTPUT_TAIL: usize = 8_000;

#[derive(Clone, Debug)]
pub enum Sandbox {
    Docker {
        image: String,
        network: String,
        timeout: Duration,
        cpus: String,
        memory: String,
    },
    /// Explicit opt-out (TANDEM_SANDBOX=disabled): verification is recorded
    /// as skipped. Never the default.
    Disabled,
}

#[derive(Clone, Debug, Serialize)]
pub struct Verdict {
    pub passed: bool,
    pub skipped: bool,
    pub exit_code: Option<i32>,
    pub timed_out: bool,
    pub duration_ms: u128,
    pub output_tail: String,
}

impl Sandbox {
    pub fn from_env() -> Self {
        let get = |k: &str, d: &str| std::env::var(k).unwrap_or_else(|_| d.to_string());
        match get("TANDEM_SANDBOX", "docker").as_str() {
            "disabled" => Sandbox::Disabled,
            _ => Sandbox::Docker {
                image: get("TANDEM_SANDBOX_IMAGE", "tandem-verify:dev"),
                network: get("TANDEM_SANDBOX_NETWORK", "none"),
                timeout: Duration::from_secs(get("TANDEM_SANDBOX_TIMEOUT_S", "600").parse().unwrap_or(600)),
                cpus: get("TANDEM_SANDBOX_CPUS", "2"),
                memory: get("TANDEM_SANDBOX_MEMORY", "4g"),
            },
        }
    }

    pub async fn verify(&self, git: &Git, commit: &str, label: &str) -> anyhow::Result<Verdict> {
        let Sandbox::Docker {
            image,
            network,
            timeout,
            cpus,
            memory,
        } = self
        else {
            return Ok(Verdict {
                passed: true,
                skipped: true,
                exit_code: None,
                timed_out: false,
                duration_ms: 0,
                output_tail: "sandbox disabled (TANDEM_SANDBOX=disabled)".into(),
            });
        };
        let started = std::time::Instant::now();
        let name = format!("tandem-verify-{label}");

        let mut archive = git
            .command()
            .args(["archive", "--format=tar", commit])
            .stdout(Stdio::piped())
            .spawn()
            .context("spawning git archive")?;
        let tar: Stdio = archive.stdout.take().context("git archive stdout")?.try_into()?;

        let child = Command::new("docker")
            .args([
                "run",
                "--rm",
                "-i",
                "--name",
                &name,
                "--network",
                network,
                "--cpus",
                cpus,
                "--memory",
                memory,
            ])
            .args(["--pids-limit", "512", "--read-only", "--tmpfs", "/tmp:rw,exec,size=1g"])
            .args([
                "--cap-drop",
                "ALL",
                "--security-opt",
                "no-new-privileges",
                "-e",
                "HOME=/tmp",
            ])
            .args([image.as_str(), "sh", "-c", SCRIPT])
            .stdin(tar)
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true)
            .spawn()
            .context("spawning docker run (is the Docker socket mounted?)")?;

        let result = tokio::time::timeout(*timeout, child.wait_with_output()).await;
        let _ = archive.wait().await;
        let duration_ms = started.elapsed().as_millis();
        let out = match result {
            Ok(out) => out?,
            Err(_) => {
                let _ = Command::new("docker").args(["rm", "-f", &name]).output().await;
                return Ok(Verdict {
                    passed: false,
                    skipped: false,
                    exit_code: None,
                    timed_out: true,
                    duration_ms,
                    output_tail: format!("verification exceeded {}s", timeout.as_secs()),
                });
            }
        };

        let mut text = String::from_utf8_lossy(&out.stdout).into_owned();
        text.push_str(&String::from_utf8_lossy(&out.stderr));
        let tail = match text.char_indices().rev().nth(OUTPUT_TAIL) {
            Some((i, _)) => format!("…{}", &text[i..]),
            None => text,
        };
        let code = out.status.code();
        Ok(Verdict {
            passed: out.status.success() || code == Some(NOTHING_TO_RUN),
            skipped: code == Some(NOTHING_TO_RUN),
            exit_code: code,
            timed_out: false,
            duration_ms,
            output_tail: tail,
        })
    }
}
