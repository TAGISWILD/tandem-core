import { Pool, type PoolClient } from "pg";

let pool: Pool | undefined;

function getPool(): Pool {
  if (!pool) {
    const connectionString = process.env.DATABASE_URL;
    if (!connectionString) throw new Error("DATABASE_URL is not set");
    pool = new Pool({ connectionString, max: 10 });
  }
  return pool;
}

export interface RequestContext {
  workspaceId?: string;
  principalId?: string;
  repeatableRead?: boolean;
}

/**
 * Runs `fn` in one transaction. The RLS context is set with set_config(..., true),
 * which is transaction-local, so it is safe behind Neon's transaction pooler.
 */
export async function tx<T>(fn: (c: PoolClient) => Promise<T>, ctx: RequestContext = {}): Promise<T> {
  const c = await getPool().connect();
  try {
    await c.query(ctx.repeatableRead ? "BEGIN ISOLATION LEVEL REPEATABLE READ" : "BEGIN");
    await c.query(
      "SELECT set_config('tandem.workspace_id', $1, true), set_config('tandem.principal_id', $2, true)",
      [ctx.workspaceId ?? "", ctx.principalId ?? ""],
    );
    const result = await fn(c);
    await c.query("COMMIT");
    return result;
  } catch (err) {
    await c.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    c.release();
  }
}
