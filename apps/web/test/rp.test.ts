import { test } from "node:test";
import assert from "node:assert/strict";
import { rpConfig } from "../lib/rp.ts";

process.env.TANDEM_RP_ID = "tandem-staging.ethiccode.in";
process.env.TANDEM_RP_ORIGIN = "https://tandem-staging.ethiccode.in";
const req = (origin: string, host = "tandem-staging.ethiccode.in") =>
  new Request("https://internal/api", { headers: { origin, host, "x-forwarded-host": host } });

test("RP comes from configuration, never from request headers", () => {
  for (const evil of ["https://attacker-phish.fly.dev", "http://localhost", "https://evil.example"]) {
    const rp = rpConfig(req(evil, new URL(evil).host));
    assert.equal(rp.id, "tandem-staging.ethiccode.in", `${evil} must not choose the RP`);
    assert.equal(rp.origin, "https://tandem-staging.ethiccode.in");
  }
});

test("exact extra origins are allowed, wildcards are not", () => {
  process.env.TANDEM_RP_EXTRA_ORIGINS = "https://tandem-staging-edge.fly.dev";
  assert.equal(rpConfig(req("https://tandem-staging-edge.fly.dev")).id, "tandem-staging-edge.fly.dev");
  assert.equal(rpConfig(req("https://other.fly.dev")).id, "tandem-staging.ethiccode.in");
  delete process.env.TANDEM_RP_EXTRA_ORIGINS;
});
