import { tx } from "@/lib/db";
import { handler, HttpError, json, readJson } from "@/lib/http";
import { sha256 } from "@/lib/secrets";

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const isUuid = (value: unknown): value is string => typeof value === "string" && UUID.test(value);

export const POST = handler(async (req) => {
  const token = /^Bearer ([^\s,]+)$/i.exec(req.headers.get("authorization") ?? "");
  if (!token) throw new HttpError(401, "unauthorised", "A Tandem CLI session is required.");
  const body = await readJson<Record<string, unknown> | null>(req, 4096);
  if (!body || !isUuid(body.scope) || !isUuid(body.operation_id) || Object.keys(body).length !== 2) {
    throw new HttpError(400, "invalid_operation", "Receipt lookup requires a repository and operation ticket.");
  }
  const result = await tx(async (db) => db.query<{ body: { error?: string } }>(
    "SELECT parallax.submission_receipt($1, $2, $3) AS body",
    [sha256(token[1]), body.scope, body.operation_id],
  ));
  const outcome = result.rows[0].body;
  return json(outcome, { status: outcome.error === "unauthorised" ? 401 : 200 });
});
