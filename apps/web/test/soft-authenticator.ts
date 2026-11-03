// A software WebAuthn authenticator for tests: P-256 / ES256, "none"
// attestation, user verification always asserted. It produces the same JSON
// shapes as @simplewebauthn/browser, so tests exercise the real server-side
// verification.

import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { isoCBOR } from "@simplewebauthn/server/helpers";

const sha256 = (b: Uint8Array) => createHash("sha256").update(b).digest();
const b64 = (b: Uint8Array) => Buffer.from(b).toString("base64url");

const FLAG_UP = 0x01;
const FLAG_UV = 0x04;
const FLAG_AT = 0x40;

export class SoftAuthenticator {
  readonly credentialId = randomBytes(16);
  private readonly keys = generateKeyPairSync("ec", { namedCurve: "P-256" });
  private userHandle = Buffer.alloc(0);
  counter = 0;
  private readonly rpId: string;
  private readonly origin: string;

  // Plain fields, not parameter properties: tests run under Node's type stripping.
  constructor(rpId: string, origin: string) {
    this.rpId = rpId;
    this.origin = origin;
  }

  private coseKey(): Uint8Array {
    const jwk = this.keys.publicKey.export({ format: "jwk" });
    return isoCBOR.encode(
      new Map<number, number | Uint8Array>([
        [1, 2], // kty: EC2
        [3, -7], // alg: ES256
        [-1, 1], // crv: P-256
        [-2, Buffer.from(jwk.x!, "base64url")],
        [-3, Buffer.from(jwk.y!, "base64url")],
      ]),
    );
  }

  private authData(flags: number, attested: boolean): Buffer {
    const count = Buffer.alloc(4);
    count.writeUInt32BE(this.counter);
    const parts = [sha256(Buffer.from(this.rpId)), Buffer.from([flags]), count];
    if (attested) {
      const len = Buffer.alloc(2);
      len.writeUInt16BE(this.credentialId.length);
      parts.push(Buffer.alloc(16) /* AAGUID */, len, this.credentialId, Buffer.from(this.coseKey()));
    }
    return Buffer.concat(parts);
  }

  private clientData(type: string, challenge: string, origin: string): Buffer {
    return Buffer.from(JSON.stringify({ type, challenge, origin, crossOrigin: false }));
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  register(options: any, origin = this.origin) {
    this.userHandle = Buffer.from(options.user.id, "base64url");
    const clientDataJSON = this.clientData("webauthn.create", options.challenge, origin);
    const attestationObject = isoCBOR.encode(
      new Map<string, unknown>([
        ["fmt", "none"],
        ["attStmt", new Map()],
        ["authData", this.authData(FLAG_UP | FLAG_UV | FLAG_AT, true)],
      ]) as Map<string, never>,
    );
    return {
      id: b64(this.credentialId),
      rawId: b64(this.credentialId),
      type: "public-key",
      authenticatorAttachment: "platform",
      clientExtensionResults: {},
      response: {
        clientDataJSON: b64(clientDataJSON),
        attestationObject: b64(attestationObject),
        transports: ["internal"],
      },
    };
  }

  /** `counter` overrides the next signature counter (to simulate a clone). */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  assert(options: any, counter?: number) {
    this.counter = counter ?? this.counter + 1;
    const clientDataJSON = this.clientData("webauthn.get", options.challenge, this.origin);
    const authenticatorData = this.authData(FLAG_UP | FLAG_UV, false);
    const signature = sign("sha256", Buffer.concat([authenticatorData, sha256(clientDataJSON)]), this.keys.privateKey);
    return {
      id: b64(this.credentialId),
      rawId: b64(this.credentialId),
      type: "public-key",
      authenticatorAttachment: "platform",
      clientExtensionResults: {},
      response: {
        clientDataJSON: b64(clientDataJSON),
        authenticatorData: b64(authenticatorData),
        signature: b64(signature),
        userHandle: b64(this.userHandle),
      },
    };
  }
}
