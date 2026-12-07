import { tx } from "@/lib/db";
import { HttpError, json, readJson } from "@/lib/http";
import { sha256 } from "@/lib/secrets";

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const STATUS: Record<string, number> = {
  unauthorised: 401, not_found: 404, claim_unavailable: 409, claim_conflict: 409, invalid_claim: 400,
};
type Result = { error?: string };

function bearerHash(req: Request): Buffer {
  const match = /^Bearer ([^\s,]+)$/i.exec(req.headers.get("authorization") ?? "");
  if (!match) throw new HttpError(401, "unauthorised", "Advisory claims require a Tandem CLI session.");
  return sha256(match[1]);
}

function response(value: Result): Response {
  return json(value, { status: value.error ? STATUS[value.error] ?? 500 : 200 });
}

export async function claimRead(req: Request): Promise<Response> {
  const hash = bearerHash(req);
  const repo = new URL(req.url).searchParams.get("repo_id");
  if (!repo || !UUID.test(repo)) throw new HttpError(400, "invalid_claim", "A repository ID is required.");
  const readOnce = () => tx((db) => db.query<{ value: Result }>(
    "SELECT parallax.read_claims($1, $2) AS value", [hash, repo],
  ), { repeatableRead: true });
  try {
    return response((await readOnce()).rows[0].value);
  } catch (error) {
    if ((error as { code?: string } | null)?.code !== "40001") throw error;
    return response((await readOnce()).rows[0].value);
  }
}

export async function claimWrite(req: Request): Promise<Response> {
  const hash = bearerHash(req);
  const body = await readJson<Record<string, unknown> | null>(req);
  const expected = body?.expected_generation;
  if (!body || Object.keys(body).length !== 5
      || ![body.repo_id, body.session_id, body.task_id].every((id) => typeof id === "string" && UUID.test(id))
      || (expected !== null && (typeof expected !== "string" || !/^[1-9]\d{0,18}$/.test(expected)
          || BigInt(expected) > 9_223_372_036_854_775_807n))
      || typeof body.ttl_seconds !== "number" || !Number.isInteger(body.ttl_seconds)
      || body.ttl_seconds < 1 || body.ttl_seconds > 300) {
    throw new HttpError(400, "invalid_claim", "Supply a repository, session, task, expected generation, and TTL of 1 to 300 seconds.");
  }
  const read = await tx((db) => db.query<{ value: Result }>(
    "SELECT parallax.write_claim($1, $2, $3, $4, $5, $6) AS value",
    [hash, body.repo_id, body.session_id, body.task_id, expected, body.ttl_seconds],
  ));
  return response(read.rows[0].value);
}
