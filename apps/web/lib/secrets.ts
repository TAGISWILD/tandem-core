import { createHash, randomBytes } from "node:crypto";

export function b64url(buf: Uint8Array): string {
  return Buffer.from(buf).toString("base64url");
}

export function fromB64url(s: string): Buffer {
  return Buffer.from(s, "base64url");
}

export function sha256(data: string | Uint8Array): Buffer {
  return createHash("sha256").update(data).digest();
}

/** A 256-bit random secret with a recognisable prefix; only its hash is stored. */
export function newSecret(prefix: string): { value: string; hash: Buffer } {
  const value = `${prefix}_${b64url(randomBytes(32))}`;
  return { value, hash: sha256(value) };
}

/** RFC 7636 S256: BASE64URL(SHA256(ASCII(code_verifier))). */
export function pkceChallenge(verifier: string): string {
  return b64url(sha256(verifier));
}
