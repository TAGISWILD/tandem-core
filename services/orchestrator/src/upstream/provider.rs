//! `UpstreamProvider` (PLAN.md §8.0): GitHub and GitLab behind one interface.
//!
//! | operation       | GitHub                                  | GitLab                              |
//! |-----------------|-----------------------------------------|-------------------------------------|
//! | credential      | App JWT (RS256) -> installation token   | project/group access token          |
//! | change request  | pull request                            | merge request                       |
//! | gate results    | check runs                              | commit statuses                     |
//! | webhook verify  | `X-Hub-Signature-256` HMAC-SHA256       | `X-Gitlab-Token`, constant-time     |
//!
//! Secrets are named by `credential_ref = "env:NAME"` and read from the
//! environment (`.env` locally, Fly secrets in staging). Installation tokens
//! are minted per job and never written anywhere.

use std::time::{Duration, SystemTime, UNIX_EPOCH};

use anyhow::{Context, bail};
use base64::{Engine, engine::general_purpose::STANDARD};
use hmac::{Hmac, KeyInit, Mac};
use serde::Serialize;
use serde_json::{Value, json};
use sha2::Sha256;
use subtle::ConstantTimeEq;

#[derive(Clone, Debug)]
pub struct Link {
    pub id: String,
    pub provider: String,
    pub api_base_url: String,
    pub git_url: String,
    pub remote_path: String,
    pub credential_ref: String,
    pub target_branch: String,
    pub promote_policy: String,
    pub last_upstream_sha: Option<String>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum GateState {
    Success,
    Failure,
    Neutral,
}

#[derive(Clone, Debug, Serialize)]
pub struct Gate {
    pub name: String,
    pub state: GateState,
    pub summary: String,
}

#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
pub struct ChangeRequest {
    pub number: u64,
    pub url: String,
    pub created: bool,
}

/// A verified push notification from the provider.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PushHook {
    pub delivery_id: String,
    pub git_ref: String,
    pub after: String,
}

/// A short-lived credential. Debug never prints the token.
pub struct Token(String);
impl std::fmt::Debug for Token {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("Token(***)")
    }
}
impl Token {
    pub fn expose(&self) -> &str {
        &self.0
    }
}

enum Kind {
    GitHub {
        app_id: String,
        installation_id: String,
        private_key: String,
    },
    GitLab {
        token: String,
    },
}

pub struct Provider {
    link: Link,
    kind: Kind,
    webhook_secret: Option<String>,
    http: reqwest::Client,
}

const USER_AGENT: &str = "tandem-upstream-sync";

impl Provider {
    /// `env` resolves secret names; in production it's `std::env::var`.
    pub fn for_link(link: &Link, env: impl Fn(&str) -> Option<String>) -> anyhow::Result<Self> {
        let base = link
            .credential_ref
            .strip_prefix("env:")
            .context("credential_ref must look like env:NAME")?;
        let need = |suffix: &str| {
            let name = format!("{base}_{suffix}");
            env(&name).with_context(|| format!("secret {name} is not set (credential_ref {})", link.credential_ref))
        };
        let kind = match link.provider.as_str() {
            "github" => Kind::GitHub {
                app_id: need("APP_ID")?,
                installation_id: need("INSTALLATION_ID")?,
                private_key: need("PRIVATE_KEY")?.replace("\\n", "\n"),
            },
            "gitlab" => Kind::GitLab { token: need("TOKEN")? },
            other => bail!("unknown provider {other}"),
        };
        let http = reqwest::Client::builder()
            .user_agent(USER_AGENT)
            .timeout(Duration::from_secs(30))
            .build()?;
        Ok(Self {
            link: link.clone(),
            kind,
            webhook_secret: env(&format!("{base}_WEBHOOK_SECRET")),
            http,
        })
    }

    fn api(&self, path: &str) -> String {
        format!("{}{path}", self.link.api_base_url.trim_end_matches('/'))
    }

    /// GitHub: "owner/name" as-is. GitLab: the URL-encoded project path.
    fn project(&self) -> String {
        match self.kind {
            Kind::GitHub { .. } => self.link.remote_path.clone(),
            Kind::GitLab { .. } => self.link.remote_path.replace('/', "%2F"),
        }
    }

    /// Mints the per-job credential.
    pub async fn mint(&self) -> anyhow::Result<Token> {
        match &self.kind {
            Kind::GitLab { token } => Ok(Token(token.clone())),
            Kind::GitHub {
                app_id,
                installation_id,
                private_key,
            } => {
                let now = SystemTime::now().duration_since(UNIX_EPOCH)?.as_secs();
                // iat backdated for clock skew; GitHub caps exp at 10 minutes.
                let claims = json!({ "iat": now - 60, "exp": now + 540, "iss": app_id });
                let key = jsonwebtoken::EncodingKey::from_rsa_pem(private_key.as_bytes())
                    .context("GitHub App private key is not a valid RSA PEM")?;
                let jwt = jsonwebtoken::encode(
                    &jsonwebtoken::Header::new(jsonwebtoken::Algorithm::RS256),
                    &claims,
                    &key,
                )?;
                let res: Value = self
                    .http
                    .post(self.api(&format!("/app/installations/{installation_id}/access_tokens")))
                    .bearer_auth(jwt)
                    .header("Accept", "application/vnd.github+json")
                    .send()
                    .await?
                    .error_for_status()
                    .context("minting GitHub installation token")?
                    .json()
                    .await?;
                Ok(Token(
                    res["token"].as_str().context("no token in response")?.to_string(),
                ))
            }
        }
    }

    /// `http.extraHeader` value for git push/fetch over HTTPS.
    pub fn git_auth_header(&self, token: &Token) -> String {
        let user = match self.kind {
            Kind::GitHub { .. } => "x-access-token",
            Kind::GitLab { .. } => "oauth2",
        };
        format!(
            "Authorization: Basic {}",
            STANDARD.encode(format!("{user}:{}", token.expose()))
        )
    }

    fn authed(&self, req: reqwest::RequestBuilder, token: &Token) -> reqwest::RequestBuilder {
        match self.kind {
            Kind::GitHub { .. } => req
                .bearer_auth(token.expose())
                .header("Accept", "application/vnd.github+json"),
            Kind::GitLab { .. } => req.header("PRIVATE-TOKEN", token.expose()),
        }
    }

    async fn call(&self, req: reqwest::RequestBuilder, token: &Token, what: &str) -> anyhow::Result<Value> {
        let res = self.authed(req, token).send().await.with_context(|| what.to_string())?;
        let status = res.status();
        let body = res.text().await?;
        if !status.is_success() {
            bail!("{what}: HTTP {status}: {}", body.chars().take(300).collect::<String>());
        }
        Ok(if body.is_empty() {
            Value::Null
        } else {
            serde_json::from_str(&body)?
        })
    }

    /// Opens the PR/MR for `head` -> target branch, or updates the open one.
    pub async fn open_or_update(
        &self,
        token: &Token,
        head: &str,
        title: &str,
        body: &str,
    ) -> anyhow::Result<ChangeRequest> {
        let base = &self.link.target_branch;
        let p = self.project();
        match self.kind {
            Kind::GitHub { .. } => {
                let owner = self.link.remote_path.split('/').next().unwrap_or_default();
                let existing = self
                    .call(
                        self.http.get(self.api(&format!("/repos/{p}/pulls"))).query(&[
                            ("head", format!("{owner}:{head}")),
                            ("base", base.clone()),
                            ("state", "open".into()),
                        ]),
                        token,
                        "listing pull requests",
                    )
                    .await?;
                if let Some(pr) = existing.as_array().and_then(|a| a.first()) {
                    let n = pr["number"].as_u64().context("pull request without number")?;
                    let pr = self
                        .call(
                            self.http
                                .patch(self.api(&format!("/repos/{p}/pulls/{n}")))
                                .json(&json!({ "title": title, "body": body })),
                            token,
                            "updating pull request",
                        )
                        .await?;
                    return Ok(ChangeRequest {
                        number: n,
                        url: pr["html_url"].as_str().unwrap_or_default().into(),
                        created: false,
                    });
                }
                let pr = self
                    .call(
                        self.http
                            .post(self.api(&format!("/repos/{p}/pulls")))
                            .json(&json!({ "title": title, "head": head, "base": base, "body": body })),
                        token,
                        "opening pull request",
                    )
                    .await?;
                Ok(ChangeRequest {
                    number: pr["number"].as_u64().context("pull request without number")?,
                    url: pr["html_url"].as_str().unwrap_or_default().into(),
                    created: true,
                })
            }
            Kind::GitLab { .. } => {
                let existing = self
                    .call(
                        self.http
                            .get(self.api(&format!("/projects/{p}/merge_requests")))
                            .query(&[
                                ("source_branch", head),
                                ("target_branch", base.as_str()),
                                ("state", "opened"),
                            ]),
                        token,
                        "listing merge requests",
                    )
                    .await?;
                if let Some(mr) = existing.as_array().and_then(|a| a.first()) {
                    let iid = mr["iid"].as_u64().context("merge request without iid")?;
                    let mr = self
                        .call(
                            self.http
                                .put(self.api(&format!("/projects/{p}/merge_requests/{iid}")))
                                .json(&json!({ "title": title, "description": body })),
                            token,
                            "updating merge request",
                        )
                        .await?;
                    return Ok(ChangeRequest {
                        number: iid,
                        url: mr["web_url"].as_str().unwrap_or_default().into(),
                        created: false,
                    });
                }
                let mr = self
                    .call(
                        self.http
                            .post(self.api(&format!("/projects/{p}/merge_requests")))
                            .json(&json!({
                                "source_branch": head, "target_branch": base, "title": title, "description": body,
                            })),
                        token,
                        "opening merge request",
                    )
                    .await?;
                Ok(ChangeRequest {
                    number: mr["iid"].as_u64().context("merge request without iid")?,
                    url: mr["web_url"].as_str().unwrap_or_default().into(),
                    created: true,
                })
            }
        }
    }

    /// Reports each gate on `sha`: a GitHub check run or a GitLab commit status.
    pub async fn post_gates(&self, token: &Token, sha: &str, gates: &[Gate]) -> anyhow::Result<()> {
        let p = self.project();
        for g in gates {
            let name = format!("tandem/{}", g.name);
            match self.kind {
                Kind::GitHub { .. } => {
                    let conclusion = match g.state {
                        GateState::Success => "success",
                        GateState::Failure => "failure",
                        GateState::Neutral => "neutral",
                    };
                    self.call(
                        self.http
                            .post(self.api(&format!("/repos/{p}/check-runs")))
                            .json(&json!({
                                "name": name, "head_sha": sha, "status": "completed", "conclusion": conclusion,
                                "output": { "title": g.summary, "summary": g.summary },
                            })),
                        token,
                        "creating check run",
                    )
                    .await?;
                }
                Kind::GitLab { .. } => {
                    let state = match g.state {
                        GateState::Success => "success",
                        GateState::Failure => "failed",
                        GateState::Neutral => "skipped",
                    };
                    self.call(
                        self.http.post(self.api(&format!("/projects/{p}/statuses/{sha}"))).json(&json!({
                            "state": state, "name": name, "description": g.summary.chars().take(255).collect::<String>(),
                        })),
                        token,
                        "posting commit status",
                    )
                    .await?;
                }
            }
        }
        Ok(())
    }

    /// Verifies a webhook and extracts the push. Ok(None) for valid,
    /// non-push events (pings, PR events). Err for a bad or missing signature.
    pub fn verify_webhook(
        &self,
        header: impl Fn(&str) -> Option<String>,
        body: &[u8],
    ) -> anyhow::Result<Option<PushHook>> {
        let secret = self
            .webhook_secret
            .as_deref()
            .context("no webhook secret configured for this link")?;
        let (event, delivery) = match self.kind {
            Kind::GitHub { .. } => {
                let sig = header("x-hub-signature-256").context("missing X-Hub-Signature-256")?;
                let hex = sig.strip_prefix("sha256=").context("malformed signature")?;
                let presented = decode_hex(hex).context("malformed signature")?;
                let mut mac = Hmac::<Sha256>::new_from_slice(secret.as_bytes())?;
                mac.update(body);
                mac.verify_slice(&presented)
                    .map_err(|_| anyhow::anyhow!("signature mismatch"))?;
                (header("x-github-event"), header("x-github-delivery"))
            }
            Kind::GitLab { .. } => {
                let presented = header("x-gitlab-token").context("missing X-Gitlab-Token")?;
                if !bool::from(presented.as_bytes().ct_eq(secret.as_bytes())) {
                    bail!("token mismatch");
                }
                (
                    header("x-gitlab-event"),
                    header("x-gitlab-event-uuid").or_else(|| header("x-gitlab-webhook-uuid")),
                )
            }
        };
        let is_push = matches!(event.as_deref(), Some("push") | Some("Push Hook"));
        if !is_push {
            return Ok(None);
        }
        let v: Value = serde_json::from_slice(body).context("webhook body is not JSON")?;
        Ok(Some(PushHook {
            delivery_id: delivery.context("missing delivery id header")?,
            git_ref: v["ref"].as_str().context("push without ref")?.to_string(),
            after: v["after"].as_str().context("push without after")?.to_string(),
        }))
    }
}

fn decode_hex(s: &str) -> Option<Vec<u8>> {
    if !s.len().is_multiple_of(2) {
        return None;
    }
    (0..s.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(&s[i..i + 2], 16).ok())
        .collect()
}
