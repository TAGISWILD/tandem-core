//! Git Smart HTTP front end for bare repos (PLAN.md §4.3).
//!
//! Every request carries a per-principal token (HTTP Basic password, which is
//! what `git` sends, or Bearer). The token is verified against `api_token` via
//! `tandem_authenticate()`. The repo is resolved under the token's workspace
//! RLS context, and the operation is checked against the token's scopes:
//! `git:read` for fetch, `git:write` for push. The request is then streamed to
//! `git http-backend`. Ref-level policy (agents push only to their own staging
//! refs, genesis `.gitattributes`) lives in the shared pre-receive hook.

mod auth;

use std::{
    env,
    net::SocketAddr,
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
use tokio::{
    io::{AsyncBufReadExt, BufReader},
    process::Command,
    signal::unix::{SignalKind, signal},
};
use tokio_util::io::{ReaderStream, StreamReader};

use auth::{Db, Principal};

const DEFAULT_HOOKS_DIR: &str = "/usr/local/share/tandem/hooks";
const SERVER_ATTRIBUTES: &str =
    "*.ts merge=tandem\n*.tsx merge=tandem\n*.mts merge=tandem\n*.cts merge=tandem\n*.py merge=tandem\n";

struct AppState {
    repo_root: PathBuf,
    db: Db,
    /// Serialises first-use creation of bare repos (see `ensure_repo`).
    init_lock: tokio::sync::Mutex<()>,
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    tracing_subscriber::fmt()
        .with_env_filter(tracing_subscriber::EnvFilter::try_from_default_env().unwrap_or_else(|_| "info".into()))
        .init();

    let repo_root = PathBuf::from(env::var("TANDEM_REPO_ROOT").unwrap_or_else(|_| "/data/repos".into()));

    let mut args = env::args().skip(1);
    match args.next().as_deref() {
        Some("enqueue") => return enqueue().await,
        Some("init-repo") => {
            let spec = args.next().context("usage: git-http init-repo <workspace>/<repo>")?;
            return init_repo(&repo_root, &spec).await;
        }
        Some(other) => bail!("unknown command: {other}"),
        None => {}
    }

    let db = Db::connect(&env::var("DATABASE_URL").context("DATABASE_URL is not set")?)?;
    if let Err(err) = db.ping().await {
        // Keep serving: requests fail closed (503) until the database is reachable.
        tracing::warn!(error = %err, "database not reachable at startup");
    }

    let state = Arc::new(AppState {
        repo_root,
        db,
        init_lock: tokio::sync::Mutex::new(()),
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

fn unauthorized() -> Response {
    (
        StatusCode::UNAUTHORIZED,
        [(header::WWW_AUTHENTICATE, "Basic realm=\"tandem\"")],
        "authentication required\n",
    )
        .into_response()
}

fn unavailable(err: anyhow::Error) -> Response {
    tracing::error!(error = %err, "database error");
    (StatusCode::SERVICE_UNAVAILABLE, "authentication backend unavailable\n").into_response()
}

async fn git_backend(
    State(state): State<Arc<AppState>>,
    UrlPath((workspace, repo, rest)): UrlPath<(String, String, String)>,
    req: Request,
) -> Response {
    let Some(token) = presented_token(req.headers()) else {
        return unauthorized();
    };
    let principal = match state.db.authenticate(&token).await {
        Ok(Some(p)) if p.kind != "web_session" => p, // browser sessions stay in the browser
        Ok(_) => return unauthorized(),
        Err(err) => return unavailable(err),
    };

    let Some(repo_name) = repo.strip_suffix(".git") else {
        return StatusCode::NOT_FOUND.into_response();
    };
    // http-backend resolves `rest` relative to GIT_PROJECT_ROOT, so anything
    // that could walk out of the repo directory is rejected here.
    if !valid_slug(&workspace)
        || !valid_slug(repo_name)
        || rest.split('/').any(|s| s.is_empty() || s == "." || s == "..")
    {
        return StatusCode::NOT_FOUND.into_response();
    }

    // Under RLS, another tenant's repo looks exactly like a missing one.
    let repo_id = match state.db.visible_repo(&principal, &workspace, repo_name).await {
        Ok(Some(id)) => id,
        Ok(None) => return StatusCode::NOT_FOUND.into_response(),
        Err(err) => return unavailable(err),
    };
    // Repos created in the web app exist only in the database until first use.
    if let Err(err) = ensure_repo(&state, &workspace, repo_name).await {
        tracing::error!(error = %err, %workspace, %repo, "could not create the bare repo");
        return StatusCode::SERVICE_UNAVAILABLE.into_response();
    }

    let needed = if is_push(&rest, req.uri().query()) {
        "git:write"
    } else {
        "git:read"
    };
    if !principal.has_scope(needed) {
        return (StatusCode::FORBIDDEN, format!("token lacks the {needed} scope\n")).into_response();
    }

    let path_info = format!("/{workspace}/{repo}/{rest}");
    match run_http_backend(&state.repo_root, &path_info, &principal, &repo_id, req).await {
        Ok(resp) => resp,
        Err(err) => {
            tracing::error!(error = %err, %path_info, "git http-backend failed");
            StatusCode::BAD_GATEWAY.into_response()
        }
    }
}

/// Push = the receive-pack service, either its advertisement or the pack upload.
fn is_push(rest: &str, query: Option<&str>) -> bool {
    rest == "git-receive-pack"
        || (rest == "info/refs" && query.is_some_and(|q| q.split('&').any(|kv| kv == "service=git-receive-pack")))
}

/// `Bearer <token>`, or HTTP Basic with the token as the password (the
/// username is ignored; the token alone identifies the principal).
fn presented_token(headers: &HeaderMap) -> Option<String> {
    let value = headers.get(header::AUTHORIZATION)?.to_str().ok()?;
    if let Some(token) = value.strip_prefix("Bearer ") {
        return Some(token.trim().to_string());
    }
    let decoded = STANDARD.decode(value.strip_prefix("Basic ")?.trim()).ok()?;
    let decoded = String::from_utf8(decoded).ok()?;
    let (_, password) = decoded.split_once(':')?;
    (!password.is_empty()).then(|| password.to_string())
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
/// The authenticated principal reaches the pre-receive hook via TANDEM_* vars.
async fn run_http_backend(
    repo_root: &Path,
    path_info: &str,
    principal: &Principal,
    repo_id: &str,
    req: Request,
) -> anyhow::Result<Response> {
    let (parts, body) = req.into_parts();
    let hdr = |name: HeaderName| parts.headers.get(name).and_then(|v| v.to_str().ok()).map(str::to_owned);

    let mut cmd = Command::new("git");
    cmd.arg("http-backend")
        .env_clear()
        .env("PATH", env::var("PATH").unwrap_or_default())
        .env("GIT_PROJECT_ROOT", repo_root)
        .env("GIT_HTTP_EXPORT_ALL", "1")
        .env("PATH_INFO", path_info)
        .env("REQUEST_METHOD", parts.method.as_str())
        .env("QUERY_STRING", parts.uri.query().unwrap_or(""))
        .env("REMOTE_USER", &principal.principal_id)
        .env("TANDEM_PRINCIPAL_ID", &principal.principal_id)
        .env("TANDEM_WORKSPACE_ID", &principal.workspace_id)
        .env("TANDEM_ROLE", &principal.role)
        .env("TANDEM_TOKEN_ID", &principal.token_id)
        .env("TANDEM_TOKEN_KIND", &principal.kind)
        .env("TANDEM_REPO_ID", repo_id)
        // The post-receive hook enqueues agent pushes for the merge queue.
        .env("DATABASE_URL", env::var("DATABASE_URL").unwrap_or_default())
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

/// Creates the bare repo on disk the first time a registered repo is used.
/// Callers have already checked that the principal can see the repo row.
async fn ensure_repo(state: &AppState, workspace: &str, repo: &str) -> anyhow::Result<()> {
    let dir = state.repo_root.join(workspace).join(format!("{repo}.git"));
    if dir.is_dir() {
        return Ok(());
    }
    let _guard = state.init_lock.lock().await;
    if dir.is_dir() {
        return Ok(()); // another request created it while we waited
    }
    tokio::fs::create_dir_all(state.repo_root.join(workspace)).await?;
    init_repo(&state.repo_root, &format!("{workspace}/{repo}")).await
}

/// Creates the bare repo on disk. Registering it in the `repo` table is a
/// separate, database-side step (see README). Hooks come from the image's
/// shared hooks dir, so updating the image updates every repo's policy.
///
/// Every repo gets `tandem-merge` as its `tandem` merge driver (PLAN.md §6),
/// so any server-side merge of paths with `merge=tandem` in .gitattributes
/// (orchestrator integrations, upstream sync) goes through the semantic
/// engine. `%P` passes the path, which picks the grammar.
async fn init_repo(repo_root: &Path, spec: &str) -> anyhow::Result<()> {
    let (workspace, repo) = spec.split_once('/').context("expected <workspace>/<repo>")?;
    if !valid_slug(workspace) || !valid_slug(repo) {
        bail!("workspace and repo must be lowercase slugs: {spec}");
    }
    let dir = repo_root.join(workspace).join(format!("{repo}.git"));
    if dir.exists() {
        bail!("{} already exists", dir.display());
    }
    let hooks = env::var("TANDEM_HOOKS_DIR").unwrap_or_else(|_| DEFAULT_HOOKS_DIR.into());

    run_git(
        Command::new("git")
            .args(["init", "--bare", "--initial-branch=main"])
            .arg(&dir),
    )
    .await?;
    for (key, value) in [
        ("http.receivepack", "true"),
        ("receive.fsckObjects", "true"),
        ("core.hooksPath", hooks.as_str()),
        ("merge.tandem.name", "Tandem entity-level semantic merge"),
        ("merge.tandem.driver", "tandem-merge %O %A %B %P"),
    ] {
        run_git(Command::new("git").arg("-C").arg(&dir).args(["config", key, value])).await?;
    }
    // A bare repo has no work tree, so server-side merges read attributes
    // from info/attributes rather than the tree's .gitattributes.
    tokio::fs::write(dir.join("info/attributes"), SERVER_ATTRIBUTES).await?;

    println!("initialized {}", dir.display());
    Ok(())
}

/// `git-http enqueue`: run by the post-receive hook with `<old> <new> <ref>`
/// lines on stdin and the pusher's context in TANDEM_* (set by
/// run_http_backend). Every ref update is recorded; agent staging refs are
/// queued for the merge queue. Output is relayed to the pushing client.
/// A failure here never undoes the push (post-receive can't), so it reports
/// and exits 0.
async fn enqueue() -> anyhow::Result<()> {
    use std::io::Read;
    let mut input = String::new();
    std::io::stdin().read_to_string(&mut input)?; // a few short lines from git
    let var = |k: &str| env::var(k).with_context(|| format!("{k} not set"));
    let result: anyhow::Result<()> = async {
        let (ws, principal, repo) = (
            var("TANDEM_WORKSPACE_ID")?,
            var("TANDEM_PRINCIPAL_ID")?,
            var("TANDEM_REPO_ID")?,
        );
        let pool = tandem_pg::pool(&var("DATABASE_URL")?)?;
        let mut client = pool.get().await?;
        let tx = client.transaction().await?;
        tandem_pg::set_context(&tx, &ws, &principal).await?;
        for line in input.lines() {
            let mut parts = line.split_whitespace();
            let (Some(old), Some(new), Some(r)) = (parts.next(), parts.next(), parts.next()) else {
                continue;
            };
            let row = tx
                .query_one(
                    "SELECT tandem_merge_enqueue($1::text::uuid, $2, $3, $4)",
                    &[&repo, &r, &old, &new],
                )
                .await?;
            if let Some(id) = row.get::<_, Option<i64>>(0) {
                println!("tandem: {r} queued for merge into main (merge request #{id})");
            }
        }
        tx.commit().await?;
        Ok(())
    }
    .await;
    if let Err(err) = result {
        println!("tandem: push accepted, but it could not be queued for merge: {err:#}");
    }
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
