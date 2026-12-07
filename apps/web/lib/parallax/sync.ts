import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { tx } from "@/lib/db";
import { HttpError, json } from "@/lib/http";
import { sha256 } from "@/lib/secrets";

const CURSOR_CONTEXT = Buffer.from("tandem-parallax-feed-v1");
const CURSOR_TTL_MS = 30 * 24 * 60 * 60 * 1000;

type Boundary = {
  workspace: string;
  principal: string;
  epoch: string;
  access_generation: string;
  position: string;
};
type Cursor = Boundary & { expires: number };
type SyncResult =
  | { error: string }
  | (Boundary & { projections: unknown[] })
  | (Boundary & { entries: unknown[]; has_more: boolean });

function cursorKey(): Buffer {
  const configured = process.env.TANDEM_PARALLAX_CURSOR_KEY ?? "";
  if (!/^[0-9a-f]{64}$/i.test(configured)) {
    throw new HttpError(503, "sync_unavailable", "Publication sync is unavailable.");
  }
  return Buffer.from(configured, "hex");
}

function seal(boundary: Boundary, key: Buffer): string {
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, nonce);
  cipher.setAAD(CURSOR_CONTEXT);
  const cursor: Cursor = {
    workspace: boundary.workspace, principal: boundary.principal, epoch: boundary.epoch,
    access_generation: boundary.access_generation, position: boundary.position,
    expires: Date.now() + CURSOR_TTL_MS,
  };
  const ciphertext = Buffer.concat([cipher.update(JSON.stringify(cursor), "utf8"), cipher.final()]);
  return Buffer.concat([nonce, cipher.getAuthTag(), ciphertext]).toString("base64url");
}

function openCursor(token: string | null, key: Buffer): Cursor {
  try {
    if (!token || !/^[A-Za-z0-9_-]{38,1024}$/.test(token)) throw new Error();
    const bytes = Buffer.from(token, "base64url");
    if (bytes.toString("base64url") !== token) throw new Error();
    const cipher = createDecipheriv("aes-256-gcm", key, bytes.subarray(0, 12));
    cipher.setAAD(CURSOR_CONTEXT);
    cipher.setAuthTag(bytes.subarray(12, 28));
    const cursor: Cursor = JSON.parse(Buffer.concat([cipher.update(bytes.subarray(28)), cipher.final()]).toString("utf8"));
    if (!Number.isSafeInteger(cursor.expires) || cursor.expires <= Date.now()
        || !/^\d{1,19}$/.test(cursor.position)) throw new Error();
    return cursor;
  } catch {
    throw new HttpError(410, "cursor_expired", "Rebuild publication sync from a fresh snapshot.");
  }
}

export async function syncRead(req: Request, snapshot: boolean): Promise<Response> {
  const bearer = /^Bearer ([^\s,]+)$/i.exec(req.headers.get("authorization") ?? "");
  if (!bearer) throw new HttpError(401, "unauthorised", "Publication sync requires a Tandem CLI session.");
  const key = cursorKey();
  const params = new URL(req.url).searchParams;
  const cursor = snapshot ? null : openCursor(params.get("cursor"), key);
  const limit = params.get("limit") ?? "100";
  if (!snapshot && (!/^\d{1,3}$/.test(limit) || Number(limit) < 1 || Number(limit) > 100)) {
    throw new HttpError(400, "invalid_limit", "Use a feed page size from 1 to 100.");
  }
  const readOnce = () => tx(async (db) => {
    const result = await db.query<{ value: SyncResult }>(
      "SELECT parallax.sync_read($1, $2, $3, $4, $5, $6, $7) AS value",
      [sha256(bearer[1]), cursor?.workspace, cursor?.principal, cursor?.epoch,
        cursor?.access_generation, cursor?.position, snapshot ? 100 : Number(limit)],
    );
    return result.rows[0].value;
  }, { repeatableRead: true });

  let result: SyncResult;
  try {
    result = await readOnce();
  } catch (error) {
    if ((error as { code?: string } | null)?.code !== "40001") throw error;
    result = await readOnce();
  }

  if ("error" in result) {
    if (result.error === "unauthorised") throw new HttpError(401, result.error, "Publication sync is unavailable.");
    if (result.error === "cursor_expired") throw new HttpError(410, result.error, "Rebuild from a fresh snapshot.");
    if (result.error === "access_changed") throw new HttpError(409, result.error, "Rebuild with current permissions.");
    throw new HttpError(400, result.error, "Invalid publication sync request.");
  }
  const access_generation = result.access_generation;
  const next = seal(result, key);
  return "projections" in result
    ? json({ projections: result.projections, watermark: next, access_generation })
    : json({ entries: result.entries, cursor: next, access_generation, has_more: result.has_more });
}
