//! Shared Postgres connection pool for Tandem's Rust services.
//!
//! TLS follows the URL's `sslmode`: Neon requires it (`sslmode=require`),
//! the local stack disables it. Roots are the Mozilla set (webpki-roots), and
//! the crypto provider is `ring`, so builds don't need cmake or aws-lc.

use std::sync::Arc;

use anyhow::Context;
use deadpool_postgres::{Config, Runtime};
pub use deadpool_postgres::{Pool, Transaction};
use tokio_postgres_rustls::MakeRustlsConnect;

pub fn pool(url: &str) -> anyhow::Result<Pool> {
    let roots = rustls::RootCertStore {
        roots: webpki_roots::TLS_SERVER_ROOTS.into(),
    };
    let tls = rustls::ClientConfig::builder_with_provider(Arc::new(rustls::crypto::ring::default_provider()))
        .with_safe_default_protocol_versions()?
        .with_root_certificates(roots)
        .with_no_client_auth();
    let cfg = Config {
        url: Some(url.to_string()),
        ..Default::default()
    };
    cfg.create_pool(Some(Runtime::Tokio1), MakeRustlsConnect::new(tls))
        .context("creating Postgres pool")
}

/// Sets the per-transaction RLS context (PLAN.md §5): every tandem_app query
/// runs inside a transaction that names its workspace and principal.
pub async fn set_context(tx: &Transaction<'_>, workspace_id: &str, principal_id: &str) -> anyhow::Result<()> {
    tx.query(
        "SELECT set_config('tandem.workspace_id', $1, true), set_config('tandem.principal_id', $2, true)",
        &[&workspace_id, &principal_id],
    )
    .await?;
    Ok(())
}
