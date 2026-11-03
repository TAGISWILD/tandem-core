import { tx } from "@/lib/db";
import { assertSameOrigin, handler, json } from "@/lib/http";
import { loginOptions } from "@/lib/webauthn";

export const POST = handler(async (req) => {
  assertSameOrigin(req);
  return json(await tx((c) => loginOptions(c, req)));
});
