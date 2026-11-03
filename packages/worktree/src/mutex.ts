/**
 * Cross-Platform Git Process Mutex Controller (PLAN.md §9)
 * Serializes Git low-level commands and worktree operations across macOS, Windows, and Linux.
 * Completely eliminates `.git/index.lock` and `HEAD.lock` collisions.
 */

import fs from "node:fs/promises";
import path from "node:path";
import lockfile from "proper-lockfile";

export interface MutexOptions {
  /** Maximum milliseconds to wait to acquire the lock before timing out */
  timeoutMs?: number;
  /** Milliseconds after which an unrefreshed lock is considered stale */
  staleMs?: number;
  /** Retries interval configuration */
  retries?: {
    retries: number;
    minTimeout: number;
    maxTimeout: number;
  };
}

export class GitMutexController {
  private static readonly inProcessQueues = new Map<string, Promise<unknown>>();

  /**
   * Executes an async operation under the cross-process Git mutex for the given repository
   */
  static async withLock<T>(
    repoRoot: string,
    operation: () => Promise<T>,
    options: MutexOptions = {}
  ): Promise<T> {
    const gitDir = path.join(repoRoot, ".git");
    const lockTarget = path.join(gitDir, "tandem_mutex.lock");

    // Ensure .git directory and tandem_mutex.lock exist
    await fs.mkdir(gitDir, { recursive: true });
    try {
      await fs.writeFile(lockTarget, "", { flag: "a" });
    } catch {
      // Ignore if file already exists
    }

    const timeout = options.timeoutMs ?? 30000;
    const stale = options.staleMs ?? 30000;
    const retries = options.retries ?? {
      retries: Math.ceil(timeout / 100),
      minTimeout: 50,
      maxTimeout: 200,
    };

    // Serialize in-process FIFO queue first to minimize OS file contention
    const canonicalKey = path.resolve(repoRoot);
    const previousQueue = GitMutexController.inProcessQueues.get(canonicalKey) ?? Promise.resolve();

    let releaseInProcess: () => void;
    const queuePromise = new Promise<void>((resolve) => {
      releaseInProcess = resolve;
    });
    GitMutexController.inProcessQueues.set(canonicalKey, queuePromise);

    await previousQueue.catch(() => {});

    let releaseFileLock: (() => Promise<void>) | null = null;
    try {
      // Acquire cross-platform file lock (works on Windows, macOS, Linux)
      releaseFileLock = await lockfile.lock(lockTarget, {
        stale,
        retries,
        onCompromised: (err) => {
          console.warn("[GitMutexController] File lock compromised:", err.message);
        },
      });

      // Execute protected operation
      return await operation();
    } finally {
      if (releaseFileLock) {
        try {
          await releaseFileLock();
        } catch (err: unknown) {
          const msg = err instanceof Error ? err.message : String(err);
          console.warn("[GitMutexController] Error releasing file lock:", msg);
        }
      }
      releaseInProcess!();
      if (GitMutexController.inProcessQueues.get(canonicalKey) === queuePromise) {
        GitMutexController.inProcessQueues.delete(canonicalKey);
      }
    }
  }

  /**
   * Helper to audit and remove any dead `.git/index.lock` or `.git/HEAD.lock` files
   */
  static async auditStaleLocks(repoRoot: string, maxAgeMs = 60000): Promise<string[]> {
    const gitDir = path.join(repoRoot, ".git");
    const lockFiles = ["index.lock", "HEAD.lock", "config.lock"];
    const cleaned: string[] = [];

    for (const lock of lockFiles) {
      const lockPath = path.join(gitDir, lock);
      try {
        const stats = await fs.stat(lockPath);
        const ageMs = Date.now() - stats.mtimeMs;
        if (ageMs > maxAgeMs) {
          await fs.unlink(lockPath);
          cleaned.push(lockPath);
          console.warn(`[GitMutexController] Cleaned stale lockfile: ${lockPath} (${Math.round(ageMs / 1000)}s old)`);
        }
      } catch {
        // Lockfile does not exist, nothing to clean
      }
    }

    return cleaned;
  }
}
