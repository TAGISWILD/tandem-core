/**
 * WebAuthn Relying Party, per environment (PLAN.md §5.1). Passkeys are bound
 * to the RP ID, so prod, staging and local never share credentials.
 *   prod     TANDEM_RP_ID=tandem.ethiccode.in          TANDEM_RP_ORIGIN=https://tandem.ethiccode.in
 *   staging  TANDEM_RP_ID=tandem-staging.ethiccode.in  TANDEM_RP_ORIGIN=https://tandem-staging.ethiccode.in
 *   local    TANDEM_RP_ID=localhost                    TANDEM_RP_ORIGIN=http://localhost:8787
 */
export interface RpConfig {
  id: string;
  origin: string;
  name: string;
  secureCookies: boolean;
}

export function rpConfig(req?: Request): RpConfig {
  const defaultId = process.env.TANDEM_RP_ID;
  const defaultOrigin = process.env.TANDEM_RP_ORIGIN;
  if (!defaultId || !defaultOrigin) throw new Error("TANDEM_RP_ID and TANDEM_RP_ORIGIN must be set");

  if (req) {
    const originHeader = req.headers.get("origin");
    const hostHeader = req.headers.get("x-forwarded-host") ?? req.headers.get("host");

    if (originHeader) {
      try {
        const u = new URL(originHeader);
        if (
          u.hostname === defaultId ||
          u.hostname.endsWith(".fly.dev") ||
          u.hostname === "localhost"
        ) {
          return {
            id: u.hostname,
            origin: u.origin,
            name: "Tandem",
            secureCookies: u.protocol === "https:",
          };
        }
      } catch {}
    } else if (hostHeader) {
      const hostname = hostHeader.split(":")[0];
      if (
        hostname === defaultId ||
        hostname.endsWith(".fly.dev") ||
        hostname === "localhost"
      ) {
        const proto = req.headers.get("x-forwarded-proto") ?? "https";
        return {
          id: hostname,
          origin: `${proto}://${hostHeader}`,
          name: "Tandem",
          secureCookies: proto === "https",
        };
      }
    }
  }

  return { id: defaultId, origin: defaultOrigin, name: "Tandem", secureCookies: defaultOrigin.startsWith("https://") };
}
