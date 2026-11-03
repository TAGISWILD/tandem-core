/**
 * Git Worktree Isolation & Lifecycle Automation Engine (PLAN.md §9)
 * Manages per-task isolated worktrees, serialized low-level commands,
 * staging ref enforcement, and pre-push blob size verification.
 */

import fs from "node:fs/promises";
import path from "node:path";
import { GitMutexController } from "./mutex.js";
import { safeGit, GitExecutionError } from "./exec.js";
import { BlobGuard } from "./blob-guard.js";

export interface WorktreeInfo {
  taskId: string;
  branchName: string;
  worktreePath: string;
  baseCommit: string;
}

export interface GitAuthor {
  name: string;
  email: string;
}

export interface PushResult {
  stagingRef: string;
  commitSha: string;
  remote: string;
}

export class WorktreeManager {
  /**
   * Dynamically allocates an isolated Git worktree for an autonomous task.
   * Gated by the cross-platform Git mutex.
   */
  static async allocateWorktree(
    repoRoot: string,
    taskId: string,
    baseCommit: string = "HEAD"
  ): Promise<WorktreeInfo> {
    const tandemDir = path.join(repoRoot, ".tandem");
    const worktreePath = path.join(tandemDir, "worktrees", taskId);
    const branchName = `tandem/${taskId}`;

    return GitMutexController.withLock(repoRoot, async () => {
      // Ensure .tandem/worktrees parent directory exists
      await fs.mkdir(path.join(tandemDir, "worktrees"), { recursive: true });

      // Clean up any stale worktree directory if it exists from a previous crash
      try {
        await fs.rm(worktreePath, { recursive: true, force: true });
      } catch {
        // Ignore
      }

      // Check if branch already exists; if so, delete it or detach
      try {
        await safeGit(["branch", "-D", branchName], { cwd: repoRoot });
      } catch {
        // Branch does not exist, which is normal
      }

      // Provision worktree via vectorized argv
      await safeGit(
        ["worktree", "add", "-b", branchName, worktreePath, baseCommit],
        { cwd: repoRoot }
      );

      // Resolve exact base commit SHA
      const revRes = await safeGit(["rev-parse", "HEAD"], { cwd: worktreePath });
      const resolvedSha = revRes.stdout.trim();

      return {
        taskId,
        branchName,
        worktreePath,
        baseCommit: resolvedSha,
      };
    });
  }

  /**
   * Commits all changes inside the isolated worktree directory.
   */
  static async commitWorktree(
    worktreePath: string,
    commitMessage: string,
    author?: GitAuthor
  ): Promise<string> {
    // Stage all changes
    await safeGit(["add", "-A"], { cwd: worktreePath });

    // Check if there are staged changes
    const statusRes = await safeGit(["status", "--porcelain"], { cwd: worktreePath });
    if (!statusRes.stdout.trim()) {
      // Nothing to commit, return current HEAD
      const headRes = await safeGit(["rev-parse", "HEAD"], { cwd: worktreePath });
      return headRes.stdout.trim();
    }

    // Commit changes
    const env: NodeJS.ProcessEnv = {};
    if (author) {
      env.GIT_AUTHOR_NAME = author.name;
      env.GIT_AUTHOR_EMAIL = author.email;
      env.GIT_COMMITTER_NAME = author.name;
      env.GIT_COMMITTER_EMAIL = author.email;
    }

    await safeGit(["commit", "-m", commitMessage], {
      cwd: worktreePath,
      env,
    });

    const shaRes = await safeGit(["rev-parse", "HEAD"], { cwd: worktreePath });
    return shaRes.stdout.trim();
  }

  /**
   * Validates blob sizes and pushes to the dedicated staging ref:
   * refs/tandem/agents/<agent_id>/<task_id>
   */
  static async pushStagingRef(
    repoRoot: string,
    worktreePath: string,
    agentId: string,
    taskId: string,
    remote: string = "origin"
  ): Promise<PushResult> {
    // 1. Mandatory Pre-Push Blob Guard: reject individual files > 50MB
    await BlobGuard.validateWorktree(worktreePath);

    // 2. Resolve target staging ref
    const stagingRef = `refs/tandem/agents/${agentId}/${taskId}`;
    const headRes = await safeGit(["rev-parse", "HEAD"], { cwd: worktreePath });
    const commitSha = headRes.stdout.trim();

    // 3. Push under Git mutex
    await GitMutexController.withLock(repoRoot, async () => {
      await safeGit(["push", remote, `HEAD:${stagingRef}`, "--force"], {
        cwd: worktreePath,
      });
    });

    return {
      stagingRef,
      commitSha,
      remote,
    };
  }

  /**
   * Tears down an isolated worktree and prunes dangling references.
   * Gated by the cross-platform Git mutex.
   */
  static async removeWorktree(
    repoRoot: string,
    taskId: string,
    force: boolean = true
  ): Promise<void> {
    const worktreePath = path.join(repoRoot, ".tandem", "worktrees", taskId);

    await GitMutexController.withLock(repoRoot, async () => {
      try {
        const args = ["worktree", "remove"];
        if (force) args.push("--force");
        args.push(worktreePath);
        await safeGit(args, { cwd: repoRoot });
      } catch (err: unknown) {
        // If git fails because directory was already removed, delete manually
        if (err instanceof GitExecutionError) {
          try {
            await fs.rm(worktreePath, { recursive: true, force: true });
          } catch {
            // Ignore
          }
        }
      }

      // Prune dead worktree metadata
      try {
        await safeGit(["worktree", "prune"], { cwd: repoRoot });
      } catch {
        // Ignore
      }
    });
  }

  /**
   * Lists all currently active Tandem worktrees
   */
  static async listWorktrees(repoRoot: string): Promise<string[]> {
    const res = await safeGit(["worktree", "list", "--porcelain"], { cwd: repoRoot });
    const lines = res.stdout.split("\n");
    const paths: string[] = [];
    for (const line of lines) {
      if (line.startsWith("worktree ")) {
        const p = line.slice("worktree ".length).trim();
        if (p.includes(".tandem/worktrees/")) {
          paths.push(p);
        }
      }
    }
    return paths;
  }
}
