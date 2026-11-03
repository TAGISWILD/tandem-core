import { tx } from "@/lib/db";
import { HttpError, assertSameOrigin, handler, json } from "@/lib/http";
import { newSecret } from "@/lib/secrets";
import { getSession } from "@/lib/session";

const TICKET_TTL_SECONDS = 60;

/**
 * Mints a short-lived `ws_ticket` so the browser can open /api/events. The
 * HttpOnly session cookie never leaves the web app; the ticket goes in the
 * WebSocket subprotocol (`token.<ticket>`), not the URL, so it isn't logged.
 * events-gw pins the socket to this session's workspace.
 */
export const POST = handler(async (req) => {
  assertSameOrigin(req);
  const session = await getSession(req);
  if (!session) throw new HttpError(401, "unauthenticated", "sign in first");
  const ticket = newSecret("tdm_wst");
  await tx((c) =>
    c.query(
      "SELECT * FROM tandem_issue_token($1, $2, 'ws_ticket', $3, '{events:read}', $2, make_interval(secs => $4))",
      [session.workspaceId, session.principalId, ticket.hash, TICKET_TTL_SECONDS],
    ),
  );
  return json({ ticket: ticket.value, expires_in: TICKET_TTL_SECONDS, path: "/api/events", subprotocol: "tandem-v1" });
});
