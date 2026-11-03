/**
 * Pre-Push Blob Guard (PLAN.md §9 & Runtime Directives)
 * Blocks any individual file > 50MB prior to pushing to staging refs (refs/tandem/agents/*).
 */

import fs from "node:fs/promises";
import path from "node:path";
import { safeGit } from "./exec.ts";

export const MAX_BLOB_SIZE_BYTES = 50 * 1024 * 1024; // 50MB

export interface OversizedFile {
  relativePath: string;
  absolutePath: string;
  sizeBytes: number;
  sizeMB: string;
}

export class BlobSizeExceededError extends Error {
  readonly oversizedFiles: OversizedFile[];
  readonly limitBytes: number;

  constructor(oversizedFiles: OversizedFile[], limitBytes: number) {
    const limitMB = Math.round(limitBytes / (1024 * 1024));
    const fileList = oversizedFiles
      .map((f) => `  - ${f.relativePath} (${f.sizeMB} MB)`)
      .join("\n");
    super(
      `Tandem pre-push guard rejected: ${oversizedFiles.length} file(s) exceed the ${limitMB}MB limit for refs/tandem/agents/*:\n${fileList}\n\nRecommendation: Use Git LFS or external S3/R2 storage for large artifacts.`
    );
    this.name = "BlobSizeExceededError";
    this.oversizedFiles = oversizedFiles;
    this.limitBytes = limitBytes;
  }
}

export class BlobGuard {
  /**
   * Scans all tracked and staged files in the worktree directory before push.
   * Throws `BlobSizeExceededError` if any single file exceeds `limitBytes`.
   */
  static async validateWorktree(
    worktreeDir: string,
    limitBytes: number = MAX_BLOB_SIZE_BYTES
  ): Promise<OversizedFile[]> {
    const oversized: OversizedFile[] = [];

    // Query git for tracked files
    let trackedFiles: string[] = [];
    try {
      const res = await safeGit(["ls-files"], { cwd: worktreeDir });
      trackedFiles = res.stdout
        .split("\n")
        .map((line) => line.trim())
        .filter(Boolean);
    } catch {
      // If not a git repo yet, fallback to file walk
      trackedFiles = await BlobGuard.walkDirectory(worktreeDir);
    }

    for (const relPath of trackedFiles) {
      const fullPath = path.resolve(worktreeDir, relPath);
      try {
        const stats = await fs.stat(fullPath);
        if (stats.isFile() && stats.size > limitBytes) {
          oversized.push({
            relativePath: relPath,
            absolutePath: fullPath,
            sizeBytes: stats.size,
            sizeMB: (stats.size / (1024 * 1024)).toFixed(2),
          });
        }
      } catch {
        // File may have been deleted or staged removal, ignore
      }
    }

    if (oversized.length > 0) {
      throw new BlobSizeExceededError(oversized, limitBytes);
    }

    return oversized;
  }

  private static async walkDirectory(dir: string, baseDir: string = dir): Promise<string[]> {
    const entries = await fs.readdir(dir, { withFileTypes: true });
    const files: string[] = [];
    for (const entry of entries) {
      if (entry.name === ".git" || entry.name === "node_modules") continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        files.push(...(await BlobGuard.walkDirectory(full, baseDir)));
      } else if (entry.isFile()) {
        files.push(path.relative(baseDir, full));
      }
    }
    return files;
  }
}
