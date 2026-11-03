#!/usr/bin/env node
/**
 * Tandem CLI Entrypoint (PLAN.md §9 & Runtime Addendum)
 */

import { loginCommand, logoutCommand, whoamiCommand, syncCommand } from "../commands.ts";

function printHelp(): void {
  console.log(`
Tandem CLI — Agent-Native Version Control & Swarm Collaboration

Usage:
  tandem <command> [options]

Commands:
  login     Launch WebAuthn browser authentication flow via loopback server
  logout    Revoke session and erase credentials from native OS keyring
  whoami    Display authenticated user, active workspace, and device ID
  sync      Reconcile local repository with Tandem remote and inspect active agent leases
  help      Display this help guide
`);
}

async function main() {
  const args = process.argv.slice(2);
  const command = args[0] ?? "help";

  switch (command) {
    case "login":
      await loginCommand(args.slice(1));
      break;
    case "logout":
      await logoutCommand();
      break;
    case "whoami":
      await whoamiCommand();
      break;
    case "sync":
      await syncCommand();
      break;
    case "help":
    case "--help":
    case "-h":
      printHelp();
      break;
    default:
      console.error(`Unknown command: '${command}'. Run 'tandem help' for usage.`);
      process.exit(1);
  }
}

main().catch((err) => {
  console.error("Fatal error:", err);
  process.exit(1);
});
