import { tx } from "@/lib/db";
import { HttpError, handler, json } from "@/lib/http";
import { getSession } from "@/lib/session";

/** Machines seen in the last minute (from `tandem run` / `tandem watch`), for the Fleet panel. */
export const GET = handler(async (req) => {
  const session = await getSession(req);
  if (!session) throw new HttpError(401, "unauthenticated", "sign in first");
  const rows = await tx(
    async (c) =>
      (
        await c.query(
          `SELECT m.machine_id, m.host, m.os, m.arch, m.cpu, m.memory, m.agents, m.mode, m.repo, m.busy, p.display_name AS owner,
                  extract(epoch FROM now() - m.last_seen) * 1000 AS age_ms
           FROM machine_presence m JOIN principal p ON p.id = m.principal_id
           WHERE m.last_seen > now() - interval '60 seconds' ORDER BY m.host`,
        )
      ).rows,
    { workspaceId: session.workspaceId, principalId: session.principalId },
  );
  return json({ machines: rows });
});
