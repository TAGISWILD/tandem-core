import { tx } from "@/lib/db";
import { HttpError, handler, json } from "@/lib/http";
import { MISSION_EVENT_TYPES } from "@/lib/mission";
import { getSession } from "@/lib/session";

/**
 * Initial state for Mission Control, read under RLS as the signed-in
 * principal (only their workspace). Live updates then come over /api/events.
 */
export const GET = handler(async (req) => {
  const session = await getSession(req);
  if (!session) throw new HttpError(401, "unauthenticated", "sign in first");
  const data = await tx(
    async (c) => {
      const events = await c.query(
        `SELECT seq, stream, type, actor_id::text, payload, occurred_at FROM event
         WHERE type = ANY($1) ORDER BY seq DESC LIMIT 400`,
        [MISSION_EVENT_TYPES],
      );
      const merges = await c.query(
        `SELECT m.id, m.ref, m.sha, m.principal_id::text, m.status, m.result, m.created_at, m.started_at, m.finished_at,
                (SELECT count(*) FROM event e WHERE e.type = 'compliance.violation'
                   AND (e.payload->>'merge_request_id')::bigint = m.id) AS violations
         FROM merge_request m ORDER BY m.id DESC LIMIT 30`,
      );
      const principals = await c.query("SELECT id::text, display_name, kind FROM principal");
      const workspace = await c.query("SELECT slug::text, name FROM workspace");
      return { events: events.rows.reverse(), merges: merges.rows, principals: principals.rows, workspace: workspace.rows[0] };
    },
    { workspaceId: session.workspaceId, principalId: session.principalId },
  );
  return json({ ...data, principal_id: session.principalId, role: session.role });
});
