//! Git Smart HTTP front end for bare repos (PLAN.md §4.3).
//!
//! Phase 0/1 scope: bootstrap-token auth, repo path validation, and a
//! streaming bridge to `git http-backend`. Per-principal RBAC, event emission
//! and lease fencing land in Phase 2+.

use std::{
    env,
    net::SocketAddr,
    os::unix::fs::PermissionsExt,
    path::{Path, PathBuf},
    process::Stdio,
    sync::Arc,
};

use anyhow::{Context, bail};
use axum::{
    Router,
    body::Body,
    extract::{Path as UrlPath, Request, State},
    http::{HeaderMap, HeaderName, StatusCode, header},
    response::{IntoResponse, Response},
    routing::{any, get},
};
use base64::{Engine, engine::general_purpose::STANDARD};
use futures_util::TryStreamExt;
use subtle::ConstantTimeEq;
use tokio::{
    io::{AsyncBufReadExt, BufReader},
    process::Command,
    signal::unix::{SignalKind, signal},
};
use tokio_util::io::{ReaderStream, StreamReader};

const PRE_RECEIVE_HOOK: &str = include_str!("../hooks/pre-receive");

struct AppState {
    repo_root: PathBuf,
    token: Vec<u8>,
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env().unwrap_or_else(|_| "info".into()),
        )
        .init();

    let repo_root =
        PathBuf::from(env::var("TANDEM_REPO_ROOT").unwrap_or_else(|_| "/data/repos".into()));

    let mut args = env::args().skip(1);
    match args.next().as_deref() {
        Some("init-repo") => {
            let spec = args
                .next()
                .context("usage: git-http init-repo <workspace>/<repo>")?;
            return init_repo(&repo_root, &spec).await;
        }
        Some(other) => bail!("unknown command: {other}"),
        None => {}
    }

    let token = env::var("TANDEM_BOOTSTRAP_TOKEN").context("TANDEM_BOOTSTRAP_TOKEN is not set")?;
    if token.len() < 32 {
        bail!("TANDEM_BOOTSTRAP_TOKEN must be at least 32 characters");
    }

    let state = Arc::new(AppState {
        repo_root,
        token: token.into_bytes(),
    });
    let app = Router::new()
        .route("/healthz", get(|| async { "ok" }))
        .route("/git/{workspace}/{repo}/{*rest}", any(git_backend))
        .with_state(state);

    let addr: SocketAddr = env::var("TANDEM_GIT_HTTP_ADDR")
        .unwrap_or_else(|_| "0.0.0.0:8081".into())
        .parse()?;
    let listener = tokio::net::TcpListener::bind(addr).await?;
    tracing::info!(%addr, "git-http listening");
    axum::serve(listener, app)
        .with_graceful_shutdown(shutdown_signal())
        .await?;
    Ok(())
}

async fn git_backend(
    State(state): State<Arc<AppState>>,
    UrlPath((workspace, repo, rest)): UrlPath<(String, String, String)>,
    req: Request,
) -> Response {
    if !authorized(&state.token, req.headers()) {
        return (
            StatusCode::UNAUTHORIZED,
            [(header::WWW_AUTHENTICATE, "Basic realm=\"tandem\"")],
            "authentication required\n",
        )
            .into_response();
    }

    let Some(repo_name) = repo.strip_suffix(".git") else {
        return StatusCode::NOT_FOUND.into_response();
    };
    // http-backend resolves `rest` relative to GIT_PROJECT_ROOT, so anything
    // that could walk out of the repo directory is rejected here.
    if !valid_slug(&workspace)
        || !valid_slug(repo_name)
        || rest.split('/').any(|s| s.is_empty() || s == "." || s == "..")
        || !state.repo_root.join(&workspace).join(&repo).is_dir()
    {
        return StatusCode::NOT_FOUND.into_response();
    }

    let path_info = format!("/{workspace}/{repo}/{rest}");
    match run_http_backend(&state.repo_root, &path_info, req).await {
        Ok(resp) => resp,
        Err(err) => {
            tracing::error!(error = %err, %path_info, "git http-backend failed");
            StatusCode::BAD_GATEWAY.into_response()
        }
    }
}

/// Accepts `Bearer <token>` or HTTP Basic with the token as the password,
/// which is what `git` sends. The Basic username is ignored until
/// per-principal tokens exist.
fn authorized(expected: &[u8], headers: &HeaderMap) -> bool {
    let Some(value) = headers
        .get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
    else {
        return false;
    };
    let presented = if let Some(token) = value.strip_prefix("Bearer ") {
        token.as_bytes().to_vec()
    } else if let Some(encoded) = value.strip_prefix("Basic ") {
        let Ok(decoded) = STANDARD.decode(encoded.trim()) else {
            return false;
        };
        match decoded.iter().position(|&c| c == b':') {
            Some(i) => decoded[i + 1..].to_vec(),
            None => return false,
        }
    } else {
        return false;
    };
    presented.ct_eq(expected).into()
}

fn valid_slug(s: &str) -> bool {
    let bytes = s.as_bytes();
    (1..=63).contains(&bytes.len())
        && bytes[0].is_ascii_alphanumeric()
        && bytes
            .iter()
            .all(|&c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == b'-')
}

/// Runs `git http-backend` as a CGI process, streaming the request body to its
/// stdin and its stdout (after the CGI header block) back as the response.
async fn run_http_backend(
    repo_root: &Path,
    path_info: &str,
    req: Request,
) -> anyhow::Result<Response> {
    let (parts, body) = req.into_parts();
    let hdr = |name: HeaderName| {
        parts
            .headers
            .get(name)
            .and_then(|v| v.to_str().ok())
            .map(str::to_owned)
    };

    let mut cmd = Command::new("git");
    cmd.arg("http-backend")
        .env_clear()
        .env("PATH", env::var("PATH").unwrap_or_default())
        .env("GIT_PROJECT_ROOT", repo_root)
        .env("GIT_HTTP_EXPORT_ALL", "1")
        .env("PATH_INFO", path_info)
        .env("REQUEST_METHOD", parts.method.as_str())
        .env("QUERY_STRING", parts.uri.query().unwrap_or(""))
        .env("REMOTE_USER", "bootstrap")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::inherit());
    for (var, name) in [
        ("CONTENT_TYPE", header::CONTENT_TYPE),
        ("CONTENT_LENGTH", header::CONTENT_LENGTH),
        ("HTTP_CONTENT_ENCODING", header::CONTENT_ENCODING),
        ("HTTP_GIT_PROTOCOL", HeaderName::from_static("git-protocol")),
    ] {
        if let Some(value) = hdr(name) {
            cmd.env(var, value);
        }
    }

    let mut child = cmd.spawn().context("spawning git http-backend")?;
    let mut stdin = child.stdin.take().context("http-backend stdin")?;
    let stdout = child.stdout.take().context("http-backend stdout")?;

    tokio::spawn(async move {
        let body = StreamReader::new(body.into_data_stream().map_err(std::io::Error::other));
        tokio::pin!(body);
        if let Err(err) = tokio::io::copy(&mut body, &mut stdin).await {
            tracing::warn!(error = %err, "streaming request body to http-backend");
        }
        // Dropping stdin closes the pipe so http-backend sees EOF.
    });
    tokio::spawn(async move {
        let _ = child.wait().await;
    });

    let mut reader = BufReader::new(stdout);
    let mut builder = Response::builder().status(StatusCode::OK);
    let mut line = String::new();
    loop {
        line.clear();
        if reader.read_line(&mut line).await? == 0 {
            bail!("http-backend closed stdout before sending headers");
        }
        let line = line.trim_end_matches(['\r', '\n']);
        if line.is_empty() {
            break;
        }
        let (name, value) = line
            .split_once(':')
            .with_context(|| format!("malformed CGI header: {line}"))?;
        let value = value.trim();
        if name.eq_ignore_ascii_case("Status") {
            let code: u16 = value.split_whitespace().next().unwrap_or("").parse()?;
            builder = builder.status(code);
        } else {
            builder = builder.header(name, value);
        }
    }

    Ok(builder.body(Body::from_stream(ReaderStream::new(reader)))?)
}

async fn init_repo(repo_root: &Path, spec: &str) -> anyhow::Result<()> {
    let (workspace, repo) = spec
        .split_once('/')
        .context("expected <workspace>/<repo>")?;
    if !valid_slug(workspace) || !valid_slug(repo) {
        bail!("workspace and repo must be lowercase slugs: {spec}");
    }
    let dir = repo_root.join(workspace).join(format!("{repo}.git"));
    if dir.exists() {
        bail!("{} already exists", dir.display());
    }

    run_git(Command::new("git").args(["init", "--bare", "--initial-branch=main"]).arg(&dir)).await?;
    for (key, value) in [("http.receivepack", "true"), ("receive.fsckObjects", "true")] {
        run_git(Command::new("git").arg("-C").arg(&dir).args(["config", key, value])).await?;
    }

    let hook = dir.join("hooks/pre-receive");
    tokio::fs::write(&hook, PRE_RECEIVE_HOOK).await?;
    tokio::fs::set_permissions(&hook, std::fs::Permissions::from_mode(0o755)).await?;

    println!("initialized {}", dir.display());
    Ok(())
}

async fn run_git(cmd: &mut Command) -> anyhow::Result<()> {
    let status = cmd.status().await?;
    if !status.success() {
        bail!("{cmd:?} failed with {status}");
    }
    Ok(())
}

async fn shutdown_signal() {
    let mut term = signal(SignalKind::terminate()).expect("installing SIGTERM handler");
    tokio::select! {
        _ = term.recv() => {}
        _ = tokio::signal::ctrl_c() => {}
    }
}
