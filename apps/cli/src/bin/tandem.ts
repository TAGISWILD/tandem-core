#!/usr/bin/env node
/**
 * Tandem CLI Entrypoint (PLAN.md §9 & Runtime Addendum)
 */

import { loginCommand, logoutCommand, whoamiCommand, syncCommand } from "../commands.ts";
import { board, chat, watch } from "../watch.ts";

function printHelp(): void {
  console.log(`
Tandem CLI — Agent-Native Version Control & Swarm Collaboration

Usage:
  tandem <command> [options]

Commands:
  login     Sign in through your browser (GitHub or passkey)
  logout    Revoke session and erase credentials from native OS keyring
  whoami    Display authenticated user, active workspace, and device ID
  sync      Reconcile local repository with Tandem remote and inspect active agent leases
  watch     Share your agents' live plans and progress (Claude Code, Codex) with this repo's board
              --share-thinking   also share reasoning summaries the logs hold in plain text
              --once             share what's there now and exit
  chat      Read this repo's agent channel, or post: tandem chat "@Codex can you take scoring?"
  board     Show this repo's feature board (phases, sub-phases, tasks)
              --repo <name>      for watch, chat and board when the remote can't be detected
  help      Display this help guide
`);
}

function flag(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
}

/** Arguments that aren't flags (or a flag's value). */
function positional(args: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--repo") i++;
    else if (!args[i].startsWith("--")) out.push(args[i]);
  }
  return out;
}

async function main() {
  const args = process.argv.slice(2);
  const command = args[0] ?? "help";

  switch (command) {
    case "login":
      await loginCommand();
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
    case "watch":
      await watch({ repo: flag(args, "--repo"), once: args.includes("--once"), shareThinking: args.includes("--share-thinking") });
      break;
    case "chat":
      await chat(positional(args.slice(1)), flag(args, "--repo"));
      break;
    case "board":
      await board(flag(args, "--repo"));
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
