/**
 * Git Credential Helper for Tandem (git-credential-tandem) (PLAN.md §9 & Runtime Addendum)
 * Seamlessly authenticates git clone, fetch, and push against git.tandem.ethiccode.in
 * by injecting tokens from the native OS keyring.
 */

import readline from "node:readline";
import { NativeKeyring } from "./keyring.ts";

export async function runGitCredentialHelper(action: string): Promise<void> {
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
    terminal: false,
  });

  const params: Record<string, string> = {};
  for await (const line of rl) {
    const trimmed = line.trim();
    if (!trimmed) break;
    const [k, v] = trimmed.split("=");
    if (k && v) params[k.trim()] = v.trim();
  }

  const host = params.host ?? "";
  const isTandemHost =
    host.includes("git.tandem.ethiccode.in") ||
    host.includes("tandem.ethiccode.in") ||
    host === "127.0.0.1:8081";

  if (action === "get") {
    if (!isTandemHost) {
      // Not our host, pass through without answering
      return;
    }

    const creds = await NativeKeyring.getCredentials();
    if (creds && creds.token) {
      process.stdout.write(`username=tandem-token\n`);
      process.stdout.write(`password=${creds.token}\n`);
    }
  } else if (action === "erase") {
    if (isTandemHost) {
      await NativeKeyring.deleteCredentials();
    }
  } else if (action === "store") {
    // We handle auth primarily via `tandem login`, but if Git passes credentials, record them
    if (isTandemHost && params.password) {
      const existing = (await NativeKeyring.getCredentials()) ?? {
        token: params.password,
        userId: params.username ?? "usr_git",
        displayName: "Git User",
        workspaceId: "ws_default",
        workspaceSlug: "tandem",
        deviceId: NativeKeyring.getDeviceId(),
        issuedAt: Date.now(),
      };
      existing.token = params.password;
      await NativeKeyring.saveCredentials(existing);
    }
  }
}
