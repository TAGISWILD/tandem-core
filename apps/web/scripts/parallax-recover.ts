// The target must be isolated and the intact authority's writers fenced.
// Run with the named maintenance login on both databases, never a service login.
import pg from "pg";

const sourceUrl = process.env.TANDEM_PARALLAX_AUTHORITY_DATABASE_URL;
const targetUrl = process.env.TANDEM_PARALLAX_RESTORE_DATABASE_URL;
const workspace = process.argv[2];
const backup = process.argv[3];
if (!sourceUrl || !targetUrl || sourceUrl === targetUrl || !workspace || !backup
    || !/^\d{4}-\d{2}-\d{2}T.*(?:Z|[+-]\d{2}:\d{2})$/i.test(backup) || !Number.isFinite(Date.parse(backup))) {
  throw new Error("Supply different authority and restore database URLs, a workspace UUID, and a backup timestamp with timezone.");
}
const source = new pg.Client({ connectionString: sourceUrl, statement_timeout: 120_000, connectionTimeoutMillis: 10_000 });
const target = new pg.Client({ connectionString: targetUrl, statement_timeout: 120_000, connectionTimeoutMillis: 10_000 });
try {
  await target.connect();
  const { rows: [hold] } = await target.query("SELECT parallax.prepare_recovery($1) AS epoch", [workspace]);
  await source.connect();
  await source.query("SELECT parallax.prepare_recovery($1)", [workspace]);
  await source.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
  const { rows: [captured] } = await source.query<{ evidence: string }>(
    "SELECT parallax.capture_recovery($1, $2)::text AS evidence", [workspace, hold.epoch],
  );
  await source.query("COMMIT");
  const { rows: [replayed] } = await target.query(
    "SELECT parallax.finish_recovery($1, $2, $3::jsonb) AS purged", [workspace, backup, captured.evidence],
  );
  console.log(JSON.stringify({ workspace, restored: true, purged: replayed.purged }));
} catch (err) {
  const code = (err as { code?: string } | null)?.code ?? "unknown";
  console.error(`Recovery did not reopen the target (${code}). Check the isolated target hold and authoritative recovery point.`);
  process.exitCode = 1;
} finally {
  await Promise.allSettled([source.end(), target.end()]);
}
