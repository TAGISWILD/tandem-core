/**
 * Ephemeral Loopback Server for WebAuthn Browser Flow (PLAN.md §9 & Runtime Addendum)
 * Spins up on a random loopback port, generates CSRF nonce, opens user browser,
 * and handles the token exchange callback.
 */

import http from "node:http";
import crypto from "node:crypto";
import { execFile } from "node:child_process";
import type { StoredToken } from "./keyring.js";
import { NativeKeyring } from "./keyring.js";

export interface LoopbackAuthOptions {
  authHost?: string;
  timeoutMs?: number;
  openBrowser?: boolean;
  port?: number;
  state?: string;
  onListening?: (port: number, state: string) => void;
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

export async function runLoopbackAuth(options: LoopbackAuthOptions = {}): Promise<StoredToken> {
  const authHost = options.authHost ?? "tandem.ethiccode.in";
  const timeoutMs = options.timeoutMs ?? 120000; // 2 minutes
  const expectedState = options.state ?? crypto.randomBytes(32).toString("hex");
  const targetPort = options.port ?? 0;

  return new Promise<StoredToken>((resolve, reject) => {
    let server: http.Server;
    let timer: NodeJS.Timeout;

    const cleanup = () => {
      clearTimeout(timer);
      if (server) {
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
        const token = url.searchParams.get("token");
        const userId = url.searchParams.get("user_id") ?? "usr_bootstrap";
        const displayName = url.searchParams.get("display_name") ?? "Developer";
        const workspaceId = url.searchParams.get("workspace_id") ?? "ws_default";
        const workspaceSlug = url.searchParams.get("workspace_slug") ?? "tandem";

        if (!stateParam || stateParam !== expectedState) {
          res.writeHead(403, { "Content-Type": "text/plain" });
          res.end("Invalid or expired state parameter. CSRF verification failed.\n");
          cleanup();
          reject(new Error("CSRF state parameter verification failed"));
          return;
        }

        if (!token) {
          res.writeHead(400, { "Content-Type": "text/plain" });
          res.end("Missing token parameter in authentication callback.\n");
          cleanup();
          reject(new Error("Missing token parameter"));
          return;
        }

        // Send Cinnabar-styled success page
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(CINNABAR_SUCCESS_HTML);

        const creds: StoredToken = {
          token,
          userId,
          displayName,
          workspaceId,
          workspaceSlug,
          deviceId: NativeKeyring.getDeviceId(),
          issuedAt: Date.now(),
        };

        cleanup();
        resolve(creds);
      } catch (err: unknown) {
        res.writeHead(500).end("Internal server error");
        cleanup();
        reject(err);
      }
    });

    server.listen(targetPort, "127.0.0.1", () => {
      const address = server.address() as import("node:net").AddressInfo;
      const port = address.port;
      const authUrl = `https://${authHost}/cli/auth?port=${port}&state=${expectedState}`;

      if (options.onListening) {
        options.onListening(port, expectedState);
      }

      console.log(`\nStarting WebAuthn login flow...`);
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
