import { tx } from "@/lib/db";
import { HttpError, json, readJson } from "@/lib/http";
import { sha256 } from "@/lib/secrets";

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const ERROR_STATUS: Record<string, number> = {
  unauthorised: 401,
  not_found: 404,
  operation_reused: 409,
  dependency_pending: 409,
  source_unavailable: 409,
  operation_expired: 410,
  invalid_operation: 400,
  invalid_proposal: 400,
  unsupported_protocol: 400,
};

type OperationResult = {
  error?: string;
  result?: string;
};

function bearerHash(req: Request): Buffer {
  const bearer = /^Bearer ([^\s,]+)$/i.exec(req.headers.get("authorization") ?? "");
  if (!bearer) throw new HttpError(401, "unauthorised", "Publication writes require a Tandem CLI session.");
  return sha256(bearer[1]);
}

function mutationResponse(result: OperationResult, appliedStatus = 200): Response {
  if (result.error) return json(result, { status: ERROR_STATUS[result.error] ?? 500 });
  return json(result, { status: result.result === "conflict" ? 409 : appliedStatus });
}

export async function issueOperation(req: Request): Promise<Response> {
  const hash = bearerHash(req);
  const body = await readJson<{ scope?: unknown } | null>(req);
  if (typeof body?.scope !== "string" || !UUID.test(body.scope) || Object.keys(body).length !== 1) {
    throw new HttpError(400, "invalid_operation", "A repository scope is required.");
  }
  const result = await tx(async (db) => db.query<{ body: OperationResult }>(
    "SELECT parallax.issue_operation($1, $2) AS body", [hash, body.scope],
  ));
  return mutationResponse(result.rows[0].body, 201);
}

export async function applyOperation(req: Request): Promise<Response> {
  const hash = bearerHash(req);
  const body = await readJson<{ expected_version?: unknown; protocol_version?: unknown } | null>(req);
  if (!body || !Number.isSafeInteger(body.protocol_version)
      || (body.expected_version !== null && !Number.isSafeInteger(body.expected_version))) {
    throw new HttpError(400, "invalid_operation", "An operation version and an expected object version are required.");
  }
  const result = await tx(async (db) => db.query<{ body: OperationResult }>(
    "SELECT parallax.apply_operation($1, $2::jsonb) AS body", [hash, JSON.stringify(body)],
  ));
  return mutationResponse(result.rows[0].body);
}
