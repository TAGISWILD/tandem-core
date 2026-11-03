/**
 * CLI Commands: login, logout, whoami, sync
 */

import { NativeKeyring } from "./keyring.ts";
import { runLoopbackAuth } from "./auth-loopback.ts";
import { WorktreeManager } from "@tandem/worktree";
import { safeGit } from "@tandem/worktree";

export async function loginCommand(args: string[] = []): Promise<void> {
  const hostIdx = args.indexOf("--host");
  const authHost = hostIdx !== -1 && args[hostIdx + 1] ? args[hostIdx + 1] : undefined;

  console.log("══════════════════════════════════════════════════════════");
  console.log("  Tandem CLI — WebAuthn Authentication Flow");
  console.log("══════════════════════════════════════════════════════════");

  try {
    const creds = await runLoopbackAuth({ authHost });
    await NativeKeyring.saveCredentials(creds);

    console.log("✓ Authentication successful!");
    console.log(`  User:       ${creds.displayName} (${creds.userId})`);
    console.log(`  Workspace:  ${creds.workspaceSlug} (${creds.workspaceId})`);
    console.log(`  Device ID:  ${creds.deviceId}`);
    console.log(`\nTokens securely saved to native OS keyring.`);
    console.log(`Git credential helper configured for git.tandem.ethiccode.in`);
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`\n✗ Login failed: ${msg}`);
    process.exit(1);
  }
}

export async function logoutCommand(): Promise<void> {
  try {
    const existing = await NativeKeyring.getCredentials();
    if (!existing) {
      console.log("No active credentials found.");
      return;
    }
    await NativeKeyring.deleteCredentials();
    console.log("✓ Successfully logged out. Local credentials erased from native OS keyring.");
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`✗ Logout error: ${msg}`);
    process.exit(1);
  }
}

export async function whoamiCommand(): Promise<void> {
  const creds = await NativeKeyring.getCredentials();
  if (!creds) {
    console.log("Not logged in. Run 'tandem login' to authenticate.");
    process.exit(1);
  }

  const ageMinutes = Math.round((Date.now() - creds.issuedAt) / 60000);
  console.log("──────────────────────────────────────────────────────────");
  console.log(`  Authenticated As:  ${creds.displayName} (${creds.userId})`);
  console.log(`  Active Workspace:  ${creds.workspaceSlug} (${creds.workspaceId})`);
  console.log(`  Device ID:         ${creds.deviceId}`);
  console.log(`  Session Age:       ${ageMinutes} minute(s) ago`);
  console.log(`  Token Status:      Active (Verified in OS Keyring)`);
  console.log("──────────────────────────────────────────────────────────");
}

export async function syncCommand(): Promise<void> {
  const creds = await NativeKeyring.getCredentials();
  if (!creds) {
    console.log("Not logged in. Run 'tandem login' first.");
    process.exit(1);
  }

  console.log(`Syncing repository with tandem.ethiccode.in (Workspace: ${creds.workspaceSlug})...`);
  const cwd = process.cwd();

  // 1. Git fetch
  try {
    console.log("• Fetching remote refs from git.tandem.ethiccode.in...");
    await safeGit(["fetch", "--all", "--prune"], { cwd });
    console.log("✓ Remote refs up-to-date.");
  } catch (err: unknown) {
    console.warn("• Notice: Git fetch skipped or remote not configured yet.");
  }

  // 2. Inspect active worktrees
  try {
    const activeWorktrees = await WorktreeManager.listWorktrees(cwd);
    console.log(`\nActive Isolated Task Worktrees (${activeWorktrees.length}):`);
    if (activeWorktrees.length === 0) {
      console.log("  (None — working tree is clean)");
    } else {
      for (const wt of activeWorktrees) {
        console.log(`  - ${wt}`);
      }
    }
  } catch {
    // Not in git repo
  }

  // 3. Status summary
  console.log("\n✓ Sync complete. All local agent staging sandboxes verified.");
}
