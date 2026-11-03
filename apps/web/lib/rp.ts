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

export function rpConfig(): RpConfig {
  const id = process.env.TANDEM_RP_ID;
  const origin = process.env.TANDEM_RP_ORIGIN;
  if (!id || !origin) throw new Error("TANDEM_RP_ID and TANDEM_RP_ORIGIN must be set");
  return { id, origin, name: "Tandem", secureCookies: origin.startsWith("https://") };
}
