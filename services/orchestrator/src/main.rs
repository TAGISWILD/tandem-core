//! Orchestrator (PLAN.md §1). As a service it currently exposes only its
//! health endpoint; the merge queue, lease reaper and outbox relay come next.
//! `orchestrator genesis` provisions the self-tracking workspace (PLAN.md §7).

mod genesis;

use std::{env, net::SocketAddr};

use axum::{Router, routing::get};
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

    let app = Router::new().route("/healthz", get(|| async { "ok" }));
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
