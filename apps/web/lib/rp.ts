/**
 * WebAuthn Relying Party, per environment (PLAN.md §5.1). Passkeys are bound
 * to the RP ID, so prod, staging and local never share credentials.
 *   prod     TANDEM_RP_ID=tandem.ethiccode.in          TANDEM_RP_ORIGIN=https://tandem.ethiccode.in
 *   staging  TANDEM_RP_ID=tandem-staging.ethiccode.in  TANDEM_RP_ORIGIN=https://tandem-staging.ethiccode.in
 *   local    TANDEM_RP_ID=localhost                    TANDEM_RP_ORIGIN=http://localhost:8787
 *
 * The RP is configuration, never derived from request headers. Origin and
 * Host are attacker-controlled: deriving the RP from them would let any page
 * on an accepted domain pass the origin check and bind passkeys to itself,
 * which is exactly the phishing WebAuthn exists to prevent.
 *
 * If one deployment genuinely serves several hostnames, list each *exact*
 * origin in TANDEM_RP_EXTRA_ORIGINS (comma-separated, e.g.
 * "https://tandem-staging-edge.fly.dev"). Its RP ID is its hostname.
 * Wildcards are not supported on purpose.
 */
export interface RpConfig {
  id: string;
  origin: string;
  name: string;
  secureCookies: boolean;
}

function fromOrigin(origin: string): RpConfig {
  const u = new URL(origin);
  return { id: u.hostname, origin: u.origin, name: "Tandem", secureCookies: u.protocol === "https:" };
}

export function rpConfig(req?: Request): RpConfig {
  const id = process.env.TANDEM_RP_ID;
  const origin = process.env.TANDEM_RP_ORIGIN;
  if (!id || !origin) throw new Error("TANDEM_RP_ID and TANDEM_RP_ORIGIN must be set");
  const primary: RpConfig = { id, origin, name: "Tandem", secureCookies: origin.startsWith("https://") };

  const presented = req?.headers.get("origin");
  if (presented && presented !== origin) {
    const extra = (process.env.TANDEM_RP_EXTRA_ORIGINS ?? "")
      .split(",")
      .map((o) => o.trim())
      .filter(Boolean);
    if (extra.includes(presented)) return fromOrigin(presented);
  }
  return primary;
}
