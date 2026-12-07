import { tx } from "@/lib/db";
import { handler, HttpError, json, readJson } from "@/lib/http";
import { sha256 } from "@/lib/secrets";

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const isUuid = (value: unknown): value is string => typeof value === "string" && UUID.test(value);

export const POST = handler(async (req) => {
  const token = /^Bearer ([^\s,]+)$/i.exec(req.headers.get("authorization") ?? "");
  if (!token) throw new HttpError(401, "unauthorised", "A Tandem CLI session is required.");
  const body = await readJson<Record<string, unknown> | null>(req, 4096);
  if (!body || !isUuid(body.scope) || !isUuid(body.source_id) || !isUuid(body.publication_id)
      || !isUuid(body.revision_id) || !Array.isArray(body.operations) || body.operations.length > 16
      || !body.operations.every(isUuid) || Object.keys(body).length !== 5) {
    throw new HttpError(400, "invalid_operation", "Publication reconciliation requires valid identifiers.");
  }
  const result = await tx(async (db) => db.query<{ body: { error?: string } }>(
    "SELECT parallax.reconcile_publication($1, $2, $3, $4, $5, $6) AS body",
    [sha256(token[1]), body.scope, body.source_id, body.publication_id, body.revision_id, body.operations],
  ));
  const state = result.rows[0].body;
  const status = state.error === "unauthorised" ? 401 : state.error === "not_found" ? 404
    : state.error === "source_unavailable" ? 409 : state.error ? 500 : 200;
  return json(state, { status });
});
