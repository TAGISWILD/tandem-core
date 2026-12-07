//! Periodic Parallax payload purge and replay retention through narrow worker routines.

use std::time::Duration;
use tandem_pg::Pool;

pub async fn run(pool: Pool) {
    let mut interval = tokio::time::interval(Duration::from_secs(60));
    interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    loop {
        interval.tick().await;
        if let Err(error) = maintain(&pool).await {
            tracing::error!(%error, "Parallax maintenance pass failed");
        }
    }
}

async fn maintain(pool: &Pool) -> anyhow::Result<()> {
    let mut connection = pool.get().await?;
    let scopes = connection
        .query("SELECT scope::text AS scope FROM parallax.maintenance_workspaces() AS result(scope)", &[])
        .await?;
    for row in scopes {
        let scope: String = row.try_get("scope")?;
        let result = async {
            let tx = connection.transaction().await?;
            tx.batch_execute("SET LOCAL statement_timeout = '30s'").await?;
            tx.query_one("SELECT parallax.maintain_workspace($1::text::uuid)", &[&scope]).await?;
            tx.commit().await?;
            Ok::<(), anyhow::Error>(())
        }
        .await;
        if let Err(error) = result {
            tracing::error!(%scope, %error, "Parallax workspace maintenance failed");
        }
    }
    Ok(())
}
