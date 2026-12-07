//! Orchestrator (PLAN.md §1). As a service: the health endpoint plus the
//! sequential merge-queue worker (queue.rs, Phase 7) when DATABASE_URL is set.
//! `orchestrator genesis` provisions the self-tracking workspace (PLAN.md §7).

use orchestrator::{genesis, parallax_maintenance, queue, upstream};

use std::{env, net::SocketAddr};

use std::sync::Arc;

use axum::{
    Router,
    routing::{get, post},
};
use tokio::signal::unix::{SignalKind, signal};

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    tracing_subscriber::fmt()
        .with_env_filter(tracing_subscriber::EnvFilter::try_from_default_env().unwrap_or_else(|_| "info".into()))
        .init();

    let mut args = std::env::args().skip(1);
    match args.next().as_deref() {
        Some("genesis") => return genesis::run(args).await,
        Some(other) => anyhow::bail!("unknown command: {other} (commands: genesis)"),
        None => {}
    }

    let mut webhook_pool = None;
    let database_url = env::var("DATABASE_URL");
    let database_pool = database_url.as_ref().ok().map(|url| tandem_pg::pool(url)).transpose()?;
    if let Some(pool) = database_pool.clone() {
        tokio::spawn(parallax_maintenance::run(pool));
    }

    match (database_url, database_pool) {
        (Ok(url), Some(pool)) if env::var("TANDEM_MERGE_QUEUE").as_deref() != Ok("off") => {
            let cfg = queue::Config::from_env(url.clone())?;
            let upstream_cfg = upstream::Config {
                repo_root: cfg.repo_root.clone(),
                git_owner: cfg.git_owner,
                poll: std::time::Duration::from_secs(1),
            };
            webhook_pool = Some(pool.clone());
            tokio::spawn(async move {
                if let Err(err) = queue::run(cfg).await {
                    tracing::error!(error = %format!("{err:#}"), "merge queue worker stopped");
                }
            });
            tokio::spawn(async move {
                if let Err(err) = upstream::run(upstream_cfg, pool).await {
                    tracing::error!(error = %format!("{err:#}"), "upstream sync worker stopped");
                }
            });
        }
        _ => tracing::warn!("merge queue and upstream sync disabled (no DATABASE_URL, or TANDEM_MERGE_QUEUE=off)"),
    }

    let app = Router::new()
        .route("/healthz", get(|| async { "ok" }))
        .route("/webhooks/upstream/{link_id}", post(upstream::webhook))
        .with_state(Arc::new(upstream::WebhookState { pool: webhook_pool }));
    let addr: SocketAddr = env::var("TANDEM_ORCH_ADDR")
        .unwrap_or_else(|_| "0.0.0.0:8070".into())
        .parse()?;
    let listener = tokio::net::TcpListener::bind(addr).await?;
    tracing::info!(%addr, "orchestrator listening");
    axum::serve(listener, app)
        .with_graceful_shutdown(shutdown_signal())
        .await?;
    Ok(())
}

async fn shutdown_signal() {
    let mut term = signal(SignalKind::terminate()).expect("installing SIGTERM handler");
    tokio::select! {
        _ = term.recv() => {}
        _ = tokio::signal::ctrl_c() => {}
    }
}
