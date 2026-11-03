/**
 * Vectorized Safe Command Execution Engine (PLAN.md §9)
 * Strictly utilizes vectorized argv arrays with `shell: false` to eliminate
 * shell-interpolation prompt injection vulnerabilities completely.
 */

import { execFile, type ExecFileOptions } from "node:child_process";

export interface CommandResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

export class GitExecutionError extends Error {
  readonly command: string;
  readonly args: string[];
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;

  constructor(
    command: string,
    args: string[],
    exitCode: number,
    stdout: string,
    stderr: string
  ) {
    super(`Command '${command} ${args.join(" ")}' failed with exit code ${exitCode}:\n${stderr || stdout}`);
    this.name = "GitExecutionError";
    this.command = command;
    this.args = args;
    this.exitCode = exitCode;
    this.stdout = stdout;
    this.stderr = stderr;
  }
}

export interface SafeExecOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  maxBufferBytes?: number;
}

/**
 * Safely executes a binary using direct argv array passing with zero subshell.
 */
export async function safeExec(
  binary: string,
  args: string[],
  options: SafeExecOptions = {}
): Promise<CommandResult> {
  const execOptions: ExecFileOptions = {
    cwd: options.cwd ?? process.cwd(),
    shell: false, // MANDATORY: Completely disables subshell invocation
    timeout: options.timeoutMs ?? 45000,
    maxBuffer: options.maxBufferBytes ?? 20 * 1024 * 1024, // 20MB buffer
    env: {
      ...process.env,
      ...options.env,
      LANG: "C", // Normalize locale for consistent parseable output
      LC_ALL: "C",
    },
  };

  return new Promise<CommandResult>((resolve, reject) => {
    execFile(binary, args, execOptions, (error, stdout, stderr) => {
      const out = stdout ? stdout.toString() : "";
      const err = stderr ? stderr.toString() : "";
      const exitCode = error ? (error.code && typeof error.code === "number" ? error.code : 1) : 0;

      if (error && exitCode !== 0) {
        reject(new GitExecutionError(binary, args, exitCode, out, err));
      } else {
        resolve({
          stdout: out,
          stderr: err,
          exitCode: 0,
        });
      }
    });
  });
}

/**
 * Executes a Git command safely with vectorized arguments.
 */
export async function safeGit(
  args: string[],
  options: SafeExecOptions = {}
): Promise<CommandResult> {
  return safeExec("git", args, options);
}
