//! Upstream sync engine against mock GitHub/GitLab APIs and real bare repos.
//! Needs `git` on PATH.

use std::{
    path::{Path, PathBuf},
    process::Command,
    sync::{Arc, Mutex},
};

use axum::{
    Json, Router,
    body::Bytes,
    extract::State,
    http::{HeaderMap, Method, Uri},
    routing::any,
};
use orchestrator::{
    git::Git,
    upstream::{
        classify, has_origin_trailer, milestone_branch, promote,
        provider::{Gate, GateState, Link, Provider},
    },
};
use rsa::pkcs8::{EncodePrivateKey, EncodePublicKey, LineEnding};
use serde_json::{Value, json};

// ── Fixtures ───────────────────────────────────────────────────────────

fn tmp(name: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "tandem-upstream-{name}-{}-{}",
        std::process::id(),
        rand::random::<u32>()
    ));
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

fn sh(dir: &Path, args: &[&str]) -> String {
    let out = Command::new("git")
        .current_dir(dir)
        .args([
            "-c",
            "user.name=t",
            "-c",
            "user.email=t@tandem.invalid",
            "-c",
            "init.defaultBranch=main",
        ])
        .args(args)
        .output()
        .unwrap();
    assert!(
        out.status.success(),
        "git {args:?}: {}",
        String::from_utf8_lossy(&out.stderr)
    );
    String::from_utf8_lossy(&out.stdout).trim().to_string()
}

/// A Tandem bare repo with main = seed <- a Tandem merge commit (with trailer),
/// and an empty bare "upstream".
struct Repos {
    tandem: PathBuf,
    upstream: PathBuf,
    work: PathBuf,
    milestone: String,
}

fn repos() -> Repos {
    let root = tmp("repos");
    let (tandem, upstream, work) = (root.join("tandem.git"), root.join("upstream.git"), root.join("work"));
    sh(&root, &["init", "-q", "--bare", tandem.to_str().unwrap()]);
    sh(&root, &["init", "-q", "--bare", upstream.to_str().unwrap()]);
    sh(&root, &["init", "-q", work.to_str().unwrap()]);
    std::fs::write(work.join("a.ts"), "export const a = 1;\n").unwrap();
    sh(&work, &["add", "-A"]);
    sh(&work, &["commit", "-qm", "seed"]);
    let seed = sh(&work, &["rev-parse", "HEAD"]);
    sh(&work, &["push", "-q", upstream.to_str().unwrap(), "HEAD:main"]); // upstream starts in sync
    std::fs::write(work.join("b.ts"), "export const b = 2;\n").unwrap();
    sh(&work, &["add", "-A"]);
    sh(&work, &["commit", "-qm", "agent work"]);
    let agent = sh(&work, &["rev-parse", "HEAD"]);
    let tree = sh(&work, &["rev-parse", "HEAD^{tree}"]);
    let merge = sh(
        &work,
        &[
            "commit-tree",
            &tree,
            "-p",
            &seed,
            "-p",
            &agent,
            "-m",
            "Merge agent via Tandem merge queue\n\nTandem-Origin: 42",
        ],
    );
    sh(
        &work,
        &[
            "push",
            "-q",
            tandem.to_str().unwrap(),
            &format!("{merge}:refs/heads/main"),
        ],
    );
    Repos {
        tandem,
        upstream,
        work,
        milestone: merge,
    }
}

// ── Mock provider APIs ─────────────────────────────────────────────────

/// (method, path, JSON body, headers) of every request the mock received.
type Calls = Arc<Mutex<Vec<(String, String, Value, HeaderMap)>>>;

#[derive(Clone, Default)]
struct Mock {
    calls: Calls,
    open_change_requests: Arc<Mutex<Vec<Value>>>,
    jwt_public_pem: Arc<Mutex<Option<String>>>,
}

async fn handle(State(m): State<Mock>, method: Method, uri: Uri, headers: HeaderMap, body: Bytes) -> Json<Value> {
    let body: Value = serde_json::from_slice(&body).unwrap_or(Value::Null);
    let path = uri.path().to_string();
    m.calls
        .lock()
        .unwrap()
        .push((method.to_string(), path.clone(), body.clone(), headers.clone()));
    let p = path.as_str();
    let reply = match (method.as_str(), p) {
        ("POST", p) if p.ends_with("/access_tokens") => {
            // Verify the App JWT exactly as GitHub would.
            let jwt = headers["authorization"]
                .to_str()
                .unwrap()
                .strip_prefix("Bearer ")
                .unwrap()
                .to_string();
            let pem = m.jwt_public_pem.lock().unwrap().clone().unwrap();
            let key = jsonwebtoken::DecodingKey::from_rsa_pem(pem.as_bytes()).unwrap();
            let mut v = jsonwebtoken::Validation::new(jsonwebtoken::Algorithm::RS256);
            v.set_required_spec_claims(&["exp", "iat", "iss"]);
            let data = jsonwebtoken::decode::<Value>(&jwt, &key, &v).expect("valid GitHub App JWT");
            assert_eq!(data.claims["iss"], "4242");
            json!({ "token": "ghs_installation_token", "expires_at": "2099-01-01T00:00:00Z" })
        }
        ("GET", p) if p.ends_with("/pulls") || p.ends_with("/merge_requests") => {
            json!(*m.open_change_requests.lock().unwrap())
        }
        ("POST", p) if p.ends_with("/pulls") => {
            let pr = json!({ "number": 7, "html_url": "https://github.example/acme/app/pull/7" });
            m.open_change_requests.lock().unwrap().push(pr.clone());
            pr
        }
        ("POST", p) if p.ends_with("/merge_requests") => {
            let mr = json!({ "iid": 3, "web_url": "https://gitlab.example/acme/app/-/merge_requests/3" });
            m.open_change_requests.lock().unwrap().push(mr.clone());
            mr
        }
        ("PATCH", _) => json!({ "number": 7, "html_url": "https://github.example/acme/app/pull/7" }),
        ("PUT", _) => json!({ "iid": 3, "web_url": "https://gitlab.example/acme/app/-/merge_requests/3" }),
        _ => json!({ "ok": true }),
    };
    Json(reply)
}

async fn serve(mock: Mock) -> String {
    let app = Router::new().route("/{*rest}", any(handle)).with_state(mock);
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    format!("http://{addr}")
}

fn link(provider: &str, api: &str, upstream: &Path, policy: &str) -> Link {
    Link {
        id: "11111111-1111-1111-1111-111111111111".into(),
        provider: provider.into(),
        api_base_url: api.into(),
        git_url: format!("file://{}", upstream.display()),
        remote_path: if provider == "github" {
            "acme/app".into()
        } else {
            "acme/platform/app".into()
        },
        credential_ref: "env:UP".into(),
        target_branch: "main".into(),
        promote_policy: policy.into(),
        last_upstream_sha: None,
    }
}

fn gates() -> Vec<Gate> {
    vec![
        Gate {
            name: "cinnabar-compliance".into(),
            state: GateState::Success,
            summary: "3 files scanned, 0 blocking".into(),
        },
        Gate {
            name: "merge-queue".into(),
            state: GateState::Neutral,
            summary: "not produced by the queue".into(),
        },
    ]
}

// ── Tests ──────────────────────────────────────────────────────────────

#[tokio::test]
async fn github_promotion_pushes_opens_then_updates_pr_and_posts_check_runs() {
    let r = repos();
    let mock = Mock::default();
    let private = rsa::RsaPrivateKey::new(&mut rand::thread_rng(), 2048).unwrap();
    let private_pem = private.to_pkcs8_pem(LineEnding::LF).unwrap().to_string();
    *mock.jwt_public_pem.lock().unwrap() = Some(private.to_public_key().to_public_key_pem(LineEnding::LF).unwrap());
    let api = serve(mock.clone()).await;

    let l = link("github", &api, &r.upstream, "change_request");
    let env = |k: &str| match k {
        "UP_APP_ID" => Some("4242".into()),
        "UP_INSTALLATION_ID" => Some("99".into()),
        "UP_PRIVATE_KEY" => Some(private_pem.clone()),
        _ => None,
    };
    let provider = Provider::for_link(&l, env).unwrap();
    let git = Git::new(r.tandem.clone(), None);

    let first = promote(&git, &provider, &l, "v1.0", &r.milestone, &gates())
        .await
        .unwrap();
    assert_eq!(first["change_request"]["created"], true);
    assert_eq!(first["change_request"]["number"], 7);
    assert_eq!(
        sh(&r.upstream, &["rev-parse", "refs/heads/tandem/v1.0"]),
        r.milestone,
        "milestone branch pushed upstream"
    );

    let second = promote(&git, &provider, &l, "v1.0", &r.milestone, &gates())
        .await
        .unwrap();
    assert_eq!(
        second["change_request"]["created"], false,
        "the open PR is updated, not duplicated"
    );

    let calls = mock.calls.lock().unwrap();
    let sig: Vec<String> = calls.iter().map(|(m, p, _, _)| format!("{m} {p}")).collect();
    assert!(
        sig.contains(&"POST /app/installations/99/access_tokens".to_string()),
        "{sig:?}"
    );
    assert!(sig.contains(&"POST /repos/acme/app/pulls".to_string()));
    assert!(sig.contains(&"PATCH /repos/acme/app/pulls/7".to_string()));
    let checks: Vec<&Value> = calls
        .iter()
        .filter(|(_, p, _, _)| p.ends_with("/check-runs"))
        .map(|(_, _, b, _)| b)
        .collect();
    assert_eq!(checks.len(), 4, "two gates x two promotions");
    assert_eq!(checks[0]["name"], "tandem/cinnabar-compliance");
    assert_eq!(checks[0]["conclusion"], "success");
    assert_eq!(checks[1]["conclusion"], "neutral");
    assert_eq!(checks[0]["head_sha"], r.milestone.as_str());
    let pr_call = calls
        .iter()
        .find(|(m, p, _, _)| m == "POST" && p.ends_with("/pulls"))
        .unwrap();
    assert_eq!(pr_call.2["head"], "tandem/v1.0");
    assert_eq!(pr_call.2["base"], "main");
    assert!(pr_call.2["body"].as_str().unwrap().contains("Tandem-Origin"));
    for (_, path, _, headers) in calls.iter().filter(|(_, p, _, _)| !p.ends_with("/access_tokens")) {
        assert_eq!(
            headers["authorization"], "Bearer ghs_installation_token",
            "{path} uses the minted installation token"
        );
    }
}

#[tokio::test]
async fn gitlab_promotion_uses_merge_requests_and_commit_statuses() {
    let r = repos();
    let mock = Mock::default();
    let api = serve(mock.clone()).await;
    let l = link("gitlab", &api, &r.upstream, "change_request");
    let provider = Provider::for_link(&l, |k| (k == "UP_TOKEN").then(|| "glpat-test".to_string())).unwrap();
    let out = promote(
        &Git::new(r.tandem.clone(), None),
        &provider,
        &l,
        "release/2",
        &r.milestone,
        &gates(),
    )
    .await
    .unwrap();
    assert_eq!(out["change_request"]["number"], 3);
    assert_eq!(
        sh(&r.upstream, &["rev-parse", "refs/heads/tandem/release/2"]),
        r.milestone
    );

    let calls = mock.calls.lock().unwrap();
    let mr = calls
        .iter()
        .find(|(m, p, _, _)| m == "POST" && p.ends_with("/merge_requests"))
        .unwrap();
    assert_eq!(
        mr.1, "/projects/acme%2Fplatform%2Fapp/merge_requests",
        "project path is URL-encoded"
    );
    assert_eq!(mr.2["source_branch"], "tandem/release/2");
    assert_eq!(mr.3["private-token"], "glpat-test");
    let states: Vec<&Value> = calls
        .iter()
        .filter(|(_, p, _, _)| p.contains("/statuses/"))
        .map(|(_, _, b, _)| &b["state"])
        .collect();
    assert_eq!(states, vec!["success", "skipped"]);
}

#[tokio::test]
async fn direct_ff_policy_fast_forwards_but_never_forces() {
    let r = repos();
    let api = serve(Mock::default()).await;
    let l = link("gitlab", &api, &r.upstream, "direct_ff");
    let provider = Provider::for_link(&l, |k| (k == "UP_TOKEN").then(|| "t".to_string())).unwrap();
    let git = Git::new(r.tandem.clone(), None);
    let out = promote(&git, &provider, &l, "ff", &r.milestone, &gates())
        .await
        .unwrap();
    assert_eq!(out["fast_forwarded"], true);
    assert_eq!(sh(&r.upstream, &["rev-parse", "main"]), r.milestone);

    // Upstream moves on; promoting an older commit must not rewrite it.
    std::fs::write(r.work.join("c.ts"), "export const c = 3;\n").unwrap();
    sh(&r.work, &["fetch", "-q", r.upstream.to_str().unwrap(), "main"]);
    sh(&r.work, &["checkout", "-q", "FETCH_HEAD"]);
    sh(&r.work, &["add", "-A"]);
    sh(&r.work, &["commit", "-qm", "upstream work"]);
    sh(&r.work, &["push", "-q", r.upstream.to_str().unwrap(), "HEAD:main"]);
    let upstream_head = sh(&r.upstream, &["rev-parse", "main"]);
    let again = promote(&git, &provider, &l, "ff", &r.milestone, &gates())
        .await
        .unwrap();
    assert_eq!(again["fast_forwarded"], false);
    assert_eq!(
        sh(&r.upstream, &["rev-parse", "main"]),
        upstream_head,
        "upstream main untouched"
    );
}

#[tokio::test]
async fn loop_prevention_recognises_our_own_promotion_echoing_back() {
    let r = repos();
    let git = Git::new(r.tandem.clone(), None);
    // Upstream merges our promoted milestone with a provider-made merge commit.
    sh(&r.work, &["fetch", "-q", r.upstream.to_str().unwrap(), "main"]);
    let upstream_main = sh(&r.work, &["rev-parse", "FETCH_HEAD"]);
    sh(&r.work, &["fetch", "-q", r.tandem.to_str().unwrap(), "main"]);
    let tree = sh(&r.work, &["rev-parse", &format!("{}^{{tree}}", r.milestone)]);
    let gh_merge = sh(
        &r.work,
        &[
            "commit-tree",
            &tree,
            "-p",
            &upstream_main,
            "-p",
            &r.milestone,
            "-m",
            "Merge pull request #7 from acme/tandem/v1.0",
        ],
    );
    sh(
        &r.work,
        &[
            "push",
            "-q",
            r.tandem.to_str().unwrap(),
            &format!("{gh_merge}:refs/tandem/upstream/x/main"),
        ],
    );
    let echo = classify(&git, &gh_merge, "refs/heads/main").await.unwrap();
    assert!(echo.is_echo(), "{echo:?}");
    assert_eq!(echo.echo_merges, vec![gh_merge.clone()]);

    // A real upstream commit on top is foreign and must be imported.
    sh(&r.work, &["checkout", "-q", &gh_merge]);
    std::fs::write(r.work.join("d.ts"), "export const d = 4;\n").unwrap();
    sh(&r.work, &["add", "-A"]);
    sh(&r.work, &["commit", "-qm", "hotfix upstream"]);
    let hotfix = sh(&r.work, &["rev-parse", "HEAD"]);
    sh(
        &r.work,
        &[
            "push",
            "-q",
            r.tandem.to_str().unwrap(),
            &format!("{hotfix}:refs/tandem/upstream/x/main"),
        ],
    );
    let foreign = classify(&git, &hotfix, "refs/heads/main").await.unwrap();
    assert!(!foreign.is_echo());
    assert_eq!(foreign.foreign, vec![hotfix]);
}

#[test]
fn origin_trailer_parsing() {
    assert!(has_origin_trailer(
        "Merge x\n\nTandem-Merge-Request: 3\nTandem-Origin: 1234\n"
    ));
    assert!(!has_origin_trailer("mentions Tandem-Origin: in prose but no seq"));
    assert!(!has_origin_trailer("Tandem-Origin: abc"));
}

#[test]
fn milestone_names_are_constrained() {
    assert_eq!(milestone_branch("v1.2.3").unwrap(), "tandem/v1.2.3");
    assert_eq!(milestone_branch("release/2026-q4").unwrap(), "tandem/release/2026-q4");
    for bad in ["", "../main", "a b", "/x", "x/", "evil;rm"] {
        assert!(milestone_branch(bad).is_err(), "{bad:?}");
    }
}

#[test]
fn webhooks_are_verified() {
    use hmac::{Hmac, KeyInit, Mac};
    let gh = link("github", "http://unused", Path::new("/tmp"), "change_request");
    let env = |k: &str| match k {
        "UP_APP_ID" => Some("1".into()),
        "UP_INSTALLATION_ID" => Some("2".into()),
        "UP_PRIVATE_KEY" => Some("unused".into()),
        "UP_WEBHOOK_SECRET" => Some("s3cret".into()),
        "UP_TOKEN" => Some("t".into()),
        _ => None,
    };
    let provider = Provider::for_link(&gh, env).unwrap();
    let body = br#"{"ref":"refs/heads/main","after":"abc123"}"#;
    let mut mac = Hmac::<sha2::Sha256>::new_from_slice(b"s3cret").unwrap();
    mac.update(body);
    let sig = format!(
        "sha256={}",
        mac.finalize()
            .into_bytes()
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect::<String>()
    );
    let headers = |sig: String, event: &'static str| {
        move |name: &str| match name {
            "x-hub-signature-256" => Some(sig.clone()),
            "x-github-event" => Some(event.to_string()),
            "x-github-delivery" => Some("d-1".to_string()),
            _ => None,
        }
    };
    let push = provider
        .verify_webhook(headers(sig.clone(), "push"), body)
        .unwrap()
        .unwrap();
    assert_eq!(
        (push.delivery_id.as_str(), push.git_ref.as_str(), push.after.as_str()),
        ("d-1", "refs/heads/main", "abc123")
    );
    assert!(
        provider
            .verify_webhook(headers(sig.clone(), "ping"), body)
            .unwrap()
            .is_none(),
        "non-push events are ignored"
    );
    let tampered = br#"{"ref":"refs/heads/main","after":"evil"}"#;
    assert!(
        provider.verify_webhook(headers(sig, "push"), tampered).is_err(),
        "tampered body rejected"
    );

    let gl = Provider::for_link(
        &link("gitlab", "http://unused", Path::new("/tmp"), "change_request"),
        env,
    )
    .unwrap();
    let gl_headers = |token: &'static str| {
        move |name: &str| match name {
            "x-gitlab-token" => Some(token.to_string()),
            "x-gitlab-event" => Some("Push Hook".to_string()),
            "x-gitlab-event-uuid" => Some("u-1".to_string()),
            _ => None,
        }
    };
    assert!(gl.verify_webhook(gl_headers("s3cret"), body).unwrap().is_some());
    assert!(gl.verify_webhook(gl_headers("wrong"), body).is_err());
}

#[test]
fn missing_secrets_name_the_variable() {
    let err = Provider::for_link(&link("github", "x", Path::new("/tmp"), "change_request"), |_| None)
        .err()
        .unwrap();
    assert!(format!("{err:#}").contains("UP_APP_ID"), "{err:#}");
}
