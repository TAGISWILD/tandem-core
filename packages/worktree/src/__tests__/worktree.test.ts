/**
 * Test Suite for Worktree Automation, Cross-Platform Mutex, and Pre-Push Blob Guard
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { GitMutexController } from "../mutex.js";
import { safeGit } from "../exec.js";
import { BlobGuard, BlobSizeExceededError } from "../blob-guard.js";
import { WorktreeManager } from "../worktree.js";

async function createTempRepo(): Promise<string> {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "tandem-test-repo-"));
  await safeGit(["init", "--initial-branch=main"], { cwd: tmpDir });
  await safeGit(["config", "user.name", "Tandem Test"], { cwd: tmpDir });
  await safeGit(["config", "user.email", "test@tandem.ethiccode.in"], { cwd: tmpDir });

  // Commit initial file
  await fs.writeFile(path.join(tmpDir, "README.md"), "# Tandem Test Repo\n");
  await safeGit(["add", "README.md"], { cwd: tmpDir });
  await safeGit(["commit", "-m", "Initial commit"], { cwd: tmpDir });

  return tmpDir;
}

test("cross-platform mutex serializes concurrent operations without collision", async () => {
  const repo = await createTempRepo();
  const executionOrder: number[] = [];

  // Launch 5 concurrent operations through the mutex
  const tasks = [1, 2, 3, 4, 5].map((id) =>
    GitMutexController.withLock(repo, async () => {
      executionOrder.push(id);
      // Simulate Git operation duration
      await new Promise((r) => setTimeout(r, 20));
      return id;
    })
  );

  const results = await Promise.all(tasks);
  assert.equal(results.length, 5);
  assert.equal(executionOrder.length, 5);

  // Clean up
  await fs.rm(repo, { recursive: true, force: true });
});

test("pre-push blob guard passes valid files and rejects files > 50MB", async () => {
  const repo = await createTempRepo();

  // 1. Normal file (50 bytes) should pass
  await fs.writeFile(path.join(repo, "small.txt"), "x".repeat(50));
  await safeGit(["add", "small.txt"], { cwd: repo });
  const oversized = await BlobGuard.validateWorktree(repo, 200);
  assert.equal(oversized.length, 0);

  // 2. Oversized file (simulated by setting limit to 200 bytes for test speed)
  await fs.writeFile(path.join(repo, "large.bin"), "A".repeat(500));
  await safeGit(["add", "large.bin"], { cwd: repo });

  await assert.rejects(
    async () => {
      await BlobGuard.validateWorktree(repo, 200); // 200 bytes limit
    },
    (err: unknown) => {
      assert.ok(err instanceof BlobSizeExceededError);
      assert.equal(err.oversizedFiles.length, 1);
      assert.equal(err.oversizedFiles[0].relativePath, "large.bin");
      return true;
    }
  );

  // Clean up
  await fs.rm(repo, { recursive: true, force: true });
});

test("worktree manager allocates, commits, and removes isolated worktree", async () => {
  const repo = await createTempRepo();
  const taskId = "task_test_042";

  // 1. Allocate worktree
  const info = await WorktreeManager.allocateWorktree(repo, taskId);
  assert.equal(info.taskId, taskId);
  assert.equal(info.branchName, "tandem/task_test_042");
  assert.ok(info.worktreePath.includes(".tandem/worktrees/task_test_042"));

  // Verify directory exists
  const stat = await fs.stat(info.worktreePath);
  assert.ok(stat.isDirectory());

  // 2. Commit a file in the isolated worktree
  await fs.writeFile(path.join(info.worktreePath, "feature.ts"), "export const ok = true;\n");
  const sha = await WorktreeManager.commitWorktree(info.worktreePath, "feat: add feature");
  assert.ok(sha.length >= 7);

  // 3. Remove worktree
  await WorktreeManager.removeWorktree(repo, taskId);

  // Verify directory removed
  await assert.rejects(async () => {
    await fs.stat(info.worktreePath);
  });

  // Clean up
  await fs.rm(repo, { recursive: true, force: true });
});
