import { NextResponse } from "next/server";
import { rpConfig } from "./rp";

export class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export function json(body: unknown, init: ResponseInit = {}): NextResponse {
  const res = NextResponse.json(body, init);
  res.headers.set("cache-control", "no-store");
  return res;
}

/** Wraps a route handler: HttpErrors become JSON errors, anything else a logged 500. */
export function handler(fn: (req: Request) => Promise<Response>) {
  return async (req: Request): Promise<Response> => {
    try {
      return await fn(req);
    } catch (err) {
      if (err instanceof HttpError) {
        return json({ error: err.code, message: err.message }, { status: err.status });
      }
      console.error("auth handler failed", err);
      return json({ error: "internal_error", message: "internal error" }, { status: 500 });
    }
  };
}

/**
 * Browser-facing POSTs must come from our own origin. SameSite=Lax already
 * blocks cross-site cookie POSTs; this also covers the pre-session endpoints.
 */
export function assertSameOrigin(req: Request): void {
  const origin = req.headers.get("origin");
  const expected = rpConfig(req).origin;
  if (origin !== expected) {
    throw new HttpError(403, "bad_origin", "request origin not allowed");
  }
}

export async function readJson<T>(req: Request, maxBytes = 64 * 1024): Promise<T> {
  const text = await req.text();
  if (text.length > maxBytes) throw new HttpError(413, "too_large", "request body too large");
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new HttpError(400, "invalid_json", "request body is not valid JSON");
  }
}

/** Only same-site paths: `/control`, never `//evil.example` or a full URL. */
export function safeNext(raw: unknown): string {
  return typeof raw === "string" && raw.startsWith("/") && !raw.startsWith("//") && !raw.startsWith("/\\") ? raw : "/control";
}
