// Shared by the /cli/auth page (from its query string) and the authorize
// endpoint (from the POST body), so both reject the same inputs.

export const CLI_SCOPES = [
  "git:read", "git:write", "mcp:lease", "events:read", "tokens:delegate",
  "parallax:read", "parallax:publish", "parallax:review",
] as const;
const DEFAULT_SCOPES = ["git:read", "git:write", "mcp:lease", "events:read"];

export interface CliParams {
  port: number;
  state: string;
  codeChallenge: string;
  scopes: string[];
  workspace?: string;
  deviceLabel: string | null;
}

type Raw = Record<string, unknown>;
type Result = { ok: true; value: CliParams } | { ok: false; error: string };

function str(v: unknown): string | undefined {
  if (Array.isArray(v)) v = v[0];
  return typeof v === "string" ? v : typeof v === "number" ? String(v) : undefined;
}

export function parseCliParams(raw: Raw): Result {
  const port = Number(str(raw.port));
  if (!Number.isInteger(port) || port < 1024 || port > 65535) {
    return { ok: false, error: "port must be an integer between 1024 and 65535" };
  }
  const state = str(raw.state) ?? "";
  if (!/^[A-Za-z0-9_-]{16,128}$/.test(state)) return { ok: false, error: "state must be 16-128 url-safe characters" };
  const codeChallenge = str(raw.code_challenge) ?? "";
  if (!/^[A-Za-z0-9_-]{43}$/.test(codeChallenge)) return { ok: false, error: "code_challenge must be an S256 PKCE challenge" };

  const scopeInput = Array.isArray(raw.scopes) ? raw.scopes.map(String) : str(raw.scopes)?.split(/[ ,]+/).filter(Boolean);
  const scopes = scopeInput?.length ? scopeInput : DEFAULT_SCOPES;
  const unknown = scopes.filter((s) => !(CLI_SCOPES as readonly string[]).includes(s));
  if (unknown.length) return { ok: false, error: `unknown scope: ${unknown.join(", ")}` };

  const workspace = str(raw.workspace);
  if (workspace !== undefined && !/^[a-z0-9][a-z0-9-]{0,62}$/.test(workspace)) return { ok: false, error: "invalid workspace" };
  const deviceLabel = str(raw.device_label)?.slice(0, 80) ?? null;

  return { ok: true, value: { port, state, codeChallenge, scopes, workspace, deviceLabel } };
}

export const SCOPE_LABELS: Record<string, string> = {
  "git:read": "Clone and fetch repositories",
  "git:write": "Push to agent staging refs",
  "mcp:lease": "Claim and release entity leases",
  "events:read": "Read the workspace event stream",
  "tokens:delegate": "Create tokens for your agents",
  "parallax:read": "Discover published Parallax revisions",
  "parallax:publish": "Submit and manage your Parallax publications",
  "parallax:review": "Review and moderate Parallax publications",
};
