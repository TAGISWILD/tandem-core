#!/usr/bin/env node
/**
 * Git Credential Helper Entrypoint for Tandem (git-credential-tandem)
 */

import { runGitCredentialHelper } from "../git-credential-helper.ts";

async function main() {
  const action = process.argv[2] ?? "get";
  await runGitCredentialHelper(action);
}

main().catch((err) => {
  console.error("git-credential-tandem error:", err);
  process.exit(1);
});
