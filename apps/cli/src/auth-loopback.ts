/**
 * Ephemeral Loopback Server for WebAuthn Browser Flow (PLAN.md §5.1 & §9)
 * PKCE Flow (RFC 7636 & RFC 8252):
 * 1. Generates cryptographic CSRF state and S256 PKCE code_verifier / code_challenge
 * 2. Starts loopback server on ephemeral port (127.0.0.1:<port>)
 * 3. Opens browser: /cli/auth?port=...&state=...&code_challenge=...
 * 4. Receives /callback?code=...&state=...
 * 5. POSTs /api/auth/cli/token { code, code_verifier, client_id: "tandem-cli" }
 * 6. Returns opaque bearer session token (tdm_cli_...) for OS keyring storage
 */

import http from "node:http";
import https from "node:https";
import crypto from "node:crypto";
import { execFile } from "node:child_process";
import type { StoredToken } from "./keyring.ts";
import { NativeKeyring } from "./keyring.ts";

export interface LoopbackAuthOptions {
  authHost?: string;
  apiHost?: string;
  timeoutMs?: number;
  openBrowser?: boolean;
  port?: number;
  state?: string;
  codeVerifier?: string;
  onListening?: (port: number, state: string, codeChallenge: string) => void;
  /** Custom token redeemer for testing / offline mocks */
  redeemToken?: (code: string, codeVerifier: string) => Promise<StoredToken>;
}

export function openUrl(url: string): void {
  const platform = process.platform;
  let cmd = "open";
  let args = [url];

  if (platform === "win32") {
    cmd = "cmd.exe";
    args = ["/c", "start", url];
  } else if (platform === "linux") {
    cmd = "xdg-open";
    args = [url];
  }

  execFile(cmd, args, { shell: false }, () => {
    // Best-effort spawn, ignore errors if headless
  });
}

const CINNABAR_SUCCESS_HTML = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <title>Tandem — CLI Authentication Successful</title>
  <style>
    :root {
      --color-accent: #F2542D; /* Sindoor */
      --color-bg: #0B0B0D;     /* Obsidian */
      --color-surface: #16161A;/* Graphite */
      --color-paper: #F7F7F5;  /* Paper */
    }
    body {
      background-color: var(--color-bg);
      color: var(--color-paper);
      font-family: -apple-system, BlinkMacSystemFont, "Parkinsans", "Segoe UI", Roboto, sans-serif;
      display: flex;
      align-items: center;
      justify-content: center;
      height: 100vh;
      margin: 0;
    }
    .card {
      background-color: var(--color-surface);
      border: 1px solid rgba(247, 247, 245, 0.1);
      border-radius: 12px;
      padding: 40px;
      max-width: 440px;
      text-align: center;
      box-shadow: 0 12px 32px rgba(0, 0, 0, 0.4);
    }
    .badge {
      display: inline-block;
      width: 48px;
      height: 48px;
      background-color: var(--color-accent);
      border-radius: 50%;
      margin-bottom: 20px;
      line-height: 48px;
      font-size: 24px;
      color: white;
    }
    h1 {
      margin: 0 0 12px;
      font-size: 22px;
      letter-spacing: -0.02em;
    }
    p {
      color: rgba(247, 247, 245, 0.7);
      font-size: 14px;
      line-height: 1.5;
      margin: 0 0 24px;
    }
    .code {
      font-family: "JetBrains Mono", monospace;
      font-size: 13px;
      background: rgba(0, 0, 0, 0.3);
      padding: 6px 12px;
      border-radius: 6px;
      border: 1px solid rgba(255, 255, 255, 0.05);
      color: var(--color-paper);
    }
  </style>
</head>
<body>
  <div class="card">
    <div class="badge">✓</div>
    <h1>Authentication Successful</h1>
    <p>Your machine is authenticated with Tandem. You may safely close this browser window and return to your terminal.</p>
    <div class="code">tandem-cli ready</div>
  </div>
</body>
</html>`;

/**
 * Executes HTTP POST to exchange PKCE one-time code for opaque session token
 */
export async function redeemCliCode(
  apiHost: string,
  code: string,
  codeVerifier: string
): Promise<StoredToken> {
  const isLocal = apiHost.startsWith("localhost") || apiHost.startsWith("127.0.0.1");
  const protocol = isLocal ? "http:" : "https:";
  const url = `${protocol}//${apiHost}/api/auth/cli/token`;

  const payload = JSON.stringify({
    code,
    code_verifier: codeVerifier,
    client_id: "tandem-cli",
  });

  return new Promise<StoredToken>((resolve, reject) => {
    const client = isLocal ? http : https;
    const req = client.request(
      url,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(payload),
        },
      },
      (res) => {
        let data = "";
        res.on("data", (chunk) => (data += chunk));
        res.on("end", () => {
          if ((res.statusCode ?? 0) >= 400) {
            reject(new Error(`Token redemption failed (${res.statusCode}): ${data}`));
            return;
          }

          try {
            const body = JSON.parse(data);
            const token = body.access_token ?? body.token;
            if (!token) {
              reject(new Error("Response missing access_token"));
              return;
            }

            const creds: StoredToken = {
              token,
              userId: body.principal_id ?? body.user_id ?? "usr_default",
              displayName: body.principal_id ?? "Developer",
              workspaceId: body.workspace?.id ?? body.workspace_id ?? "ws_default",
              workspaceSlug: body.workspace?.slug ?? body.workspace_slug ?? "tandem",
              deviceId: NativeKeyring.getDeviceId(),
              issuedAt: Date.now(),
            };
            resolve(creds);
          } catch (err: unknown) {
            reject(new Error(`Failed to parse token response: ${(err as Error).message}`));
          }
        });
      }
    );

    req.on("error", reject);
    req.write(payload);
    req.end();
  });
}

export async function runLoopbackAuth(options: LoopbackAuthOptions = {}): Promise<StoredToken> {
  const authHost = options.authHost ?? process.env.TANDEM_AUTH_HOST ?? "tandem-staging.ethiccode.in";
  const apiHost = options.apiHost ?? process.env.TANDEM_API_HOST ?? authHost;
  const timeoutMs = options.timeoutMs ?? 120000; // 2 minutes

  // 1. Generate PKCE parameters (RFC 7636)
  // code_verifier: 32 random bytes in base64url (43 chars, url-safe)
  const codeVerifier = options.codeVerifier ?? crypto.randomBytes(32).toString("base64url");
  // code_challenge: S256(code_verifier)
  const codeChallenge = crypto
    .createHash("sha256")
    .update(codeVerifier)
    .digest("base64url");

  // CSRF state nonce: 32 random bytes in hex (64 chars, url-safe)
  const expectedState = options.state ?? crypto.randomBytes(32).toString("hex");
  const targetPort = options.port ?? 0;

  return new Promise<StoredToken>((resolve, reject) => {
    let server: http.Server;
    let timer: NodeJS.Timeout;

    const cleanup = () => {
      clearTimeout(timer);
      if (server) {
        server.closeAllConnections?.();
        server.close();
      }
    };

    server = http.createServer(async (req, res) => {
      try {
        const url = new URL(req.url ?? "/", "http://127.0.0.1");

        if (url.pathname !== "/callback") {
          res.writeHead(404).end("Not found");
          return;
        }

        const stateParam = url.searchParams.get("state");
        const code = url.searchParams.get("code");

        if (!stateParam || stateParam !== expectedState) {
          res.writeHead(403, { "Content-Type": "text/plain" });
          res.end("Invalid or expired state parameter. CSRF verification failed.\n");
          cleanup();
          reject(new Error("CSRF state parameter verification failed"));
          return;
        }

        if (!code) {
          res.writeHead(400, { "Content-Type": "text/plain" });
          res.end("Missing code parameter in authorization callback.\n");
          cleanup();
          reject(new Error("Missing code parameter"));
          return;
        }

        // Send Cinnabar-styled success page to browser immediately
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(CINNABAR_SUCCESS_HTML);

        // Step 4: Exchange code for opaque bearer token via PKCE
        try {
          let creds: StoredToken;
          if (options.redeemToken) {
            creds = await options.redeemToken(code, codeVerifier);
          } else {
            creds = await redeemCliCode(apiHost, code, codeVerifier);
          }
          cleanup();
          resolve(creds);
        } catch (tokenErr: unknown) {
          cleanup();
          reject(tokenErr);
        }
      } catch (err: unknown) {
        res.writeHead(500).end("Internal server error");
        cleanup();
        reject(err);
      }
    });

    server.listen(targetPort, "127.0.0.1", () => {
      const address = server.address() as import("node:net").AddressInfo;
      const port = address.port;
      const protocol = authHost.startsWith("localhost") || authHost.startsWith("127.0.0.1") ? "http:" : "https:";
      const authUrl = `${protocol}//${authHost}/cli/auth?port=${port}&state=${expectedState}&code_challenge=${codeChallenge}&code_challenge_method=S256`;

      if (options.onListening) {
        options.onListening(port, expectedState, codeChallenge);
      }

      console.log(`\nOpening your browser to sign in...`);
      console.log(`If your browser does not open automatically, visit:\n${authUrl}\n`);

      if (options.openBrowser !== false) {
        openUrl(authUrl);
      }

      timer = setTimeout(() => {
        cleanup();
        reject(new Error("Authentication timed out after 2 minutes"));
      }, timeoutMs);
    });
  });
}
