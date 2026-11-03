//! Per-principal token verification against Postgres (PLAN.md §5.1).
//!
//! Tokens are looked up by SHA-256 through `tandem_authenticate()`, which
//! checks revocation, absolute and idle expiry, and the live membership role,
//! and caps scopes to that role. Repos are then resolved inside a transaction
//! scoped to the token's workspace, so row-level security, not this code,
//! decides what the caller can see.

use std::sync::Arc;

use anyhow::Context;
use deadpool_postgres::{Config, Pool, Runtime};
use sha2::{Digest, Sha256};
use tokio_postgres_rustls::MakeRustlsConnect;

#[derive(Clone, Debug)]
pub struct Principal {
    pub token_id: String,
    pub principal_id: String,
    pub workspace_id: String,
    pub kind: String,
    pub role: String,
    pub scopes: Vec<String>,
}

impl Principal {
    pub fn has_scope(&self, scope: &str) -> bool {
        self.scopes.iter().any(|s| s == scope)
    }
}

#[derive(Clone)]
pub struct Db {
    pool: Pool,
}

impl Db {
    /// `DATABASE_URL` is a login user in the `tandem_app` group. TLS is
    /// negotiated per the URL's `sslmode` (Neon requires it; local dev disables it).
    pub fn connect(url: &str) -> anyhow::Result<Self> {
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
        let pool = cfg
            .create_pool(Some(Runtime::Tokio1), MakeRustlsConnect::new(tls))
            .context("creating Postgres pool")?;
        Ok(Self { pool })
    }

    pub async fn ping(&self) -> anyhow::Result<()> {
        self.pool.get().await?.simple_query("SELECT 1").await?;
        Ok(())
    }

    pub async fn authenticate(&self, token: &str) -> anyhow::Result<Option<Principal>> {
        let hash = Sha256::digest(token.as_bytes()).to_vec();
        let client = self.pool.get().await?;
        let row = client
            .query_opt(
                "SELECT token_id::text, principal_id::text, workspace_id::text, kind, role::text, scopes
                 FROM tandem_authenticate($1)",
                &[&hash],
            )
            .await?;
        Ok(row.map(|r| Principal {
            token_id: r.get(0),
            principal_id: r.get(1),
            workspace_id: r.get(2),
            kind: r.get(3),
            role: r.get(4),
            scopes: r.get(5),
        }))
    }

    /// The repo's id if it exists *and* RLS lets this principal see it. A repo
    /// in another workspace is indistinguishable from one that doesn't exist.
    pub async fn visible_repo(&self, p: &Principal, workspace: &str, repo: &str) -> anyhow::Result<Option<String>> {
        let mut client = self.pool.get().await?;
        let tx = client.transaction().await?;
        tx.query(
            "SELECT set_config('tandem.workspace_id', $1, true), set_config('tandem.principal_id', $2, true)",
            &[&p.workspace_id, &p.principal_id],
        )
        .await?;
        let row = tx
            .query_opt(
                "SELECT r.id::text FROM repo r JOIN workspace w ON w.id = r.workspace_id
                 WHERE w.slug::text = $1 AND r.name = $2",
                &[&workspace, &repo],
            )
            .await?;
        tx.commit().await?;
        Ok(row.map(|r| r.get(0)))
    }
}
