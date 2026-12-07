// Read-only git access for the code browser. Repos are mounted read-only;
// callers must have resolved the repo under RLS first (repoDetail), so this
// layer only ever sees repos the signed-in person can read.
//
// Every git call is an argv array (no shell), refs and paths are validated,
// options are ended with --end-of-options, and output is size-capped.

import { execFile } from "node:child_process";
import { join } from "node:path";

const ROOT = () => process.env.TANDEM_REPO_ROOT || "/data/repos";
const MAX_OUT = 8 * 1024 * 1024;
export const MAX_BLOB = 1024 * 1024;
export const MAX_PATCH = 512 * 1024;

const REF = /^(?!-)(?!.*\.\.)(?!.*\/\/)[A-Za-z0-9._\/-]{1,200}$/;
const SHA = /^[0-9a-f]{7,64}$/;

export function validRef(ref: string): boolean {
  return REF.test(ref) && !ref.endsWith("/") && !ref.endsWith(".lock");
}

/** Repo-relative path: no leading slash or dash, no dot segments, no NUL. */
export function cleanPath(raw: string[] | string | undefined): string | null {
  const parts = (Array.isArray(raw) ? raw : (raw ?? "").split("/")).map((p) => decodeURIComponent(p)).filter(Boolean);
  if (parts.some((p) => p === "." || p === ".." || p.includes("\0") || p.startsWith("-"))) return null;
  return parts.join("/");
}

function git(workspace: string, repo: string, args: string[], maxBuffer = MAX_OUT): Promise<Buffer> {
  const dir = join(ROOT(), workspace, `${repo}.git`);
  return new Promise((resolve, reject) => {
    execFile(
      "git",
      ["-c", "safe.directory=*", "-c", "core.quotePath=false", "--git-dir", dir, "--no-pager", ...args],
      {
        encoding: "buffer",
        maxBuffer,
        timeout: 10_000,
        env: { PATH: process.env.PATH ?? "/usr/bin:/bin", GIT_CONFIG_NOSYSTEM: "1", HOME: "/tmp", GIT_TERMINAL_PROMPT: "0", NODE_ENV: process.env.NODE_ENV },
      },
      (err, stdout) => (err ? reject(err) : resolve(stdout as Buffer)),
    );
  });
}

const text = async (w: string, r: string, args: string[]) => (await git(w, r, args)).toString("utf8");

export interface Refs {
  branches: string[];
  staging: string[];
  defaultBranch: string | null;
}

export async function refs(workspace: string, repo: string): Promise<Refs> {
  const out = await text(workspace, repo, ["for-each-ref", "--sort=-committerdate", "--format=%(refname)", "refs/heads", "refs/tandem/agents"]).catch(() => "");
  const all = out.split("\n").filter(Boolean);
  const branches = all.filter((r) => r.startsWith("refs/heads/")).map((r) => r.slice(11));
  const staging = all.filter((r) => r.startsWith("refs/tandem/agents/")).map((r) => r.slice(5));
  const defaultBranch = branches.includes("main") ? "main" : (branches[0] ?? null);
  return { branches, staging, defaultBranch };
}

/** A ref as typed in the URL: a branch name, a tandem/agents/... staging ref, or a commit id. */
export function qualify(ref: string): string {
  if (SHA.test(ref)) return ref;
  if (ref.startsWith("tandem/agents/")) return `refs/${ref}`;
  return `refs/heads/${ref}`;
}

export interface TreeEntry {
  name: string;
  path: string;
  type: "tree" | "blob" | "commit";
  size: number | null;
}

export async function tree(workspace: string, repo: string, ref: string, path: string): Promise<TreeEntry[] | null> {
  const spec = `${qualify(ref)}:${path}`;
  const out = await git(workspace, repo, ["ls-tree", "-z", "-l", "--end-of-options", spec]).catch(() => null);
  if (!out) return null;
  const entries = out
    .toString("utf8")
    .split("\0")
    .filter(Boolean)
    .map((line) => {
      const [meta, name] = line.split("\t");
      const [, type, , size] = meta.split(/\s+/);
      return { name, path: path ? `${path}/${name}` : name, type: type as TreeEntry["type"], size: size === "-" ? null : Number(size) };
    });
  return entries.sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name) : a.type === "tree" ? -1 : 1));
}

export interface Blob {
  size: number;
  binary: boolean;
  truncated: boolean;
  text: string | null;
}

export async function blob(workspace: string, repo: string, ref: string, path: string): Promise<Blob | null> {
  const spec = `${qualify(ref)}:${path}`;
  const type = (await text(workspace, repo, ["cat-file", "-t", "--end-of-options", spec]).catch(() => "")).trim();
  if (type !== "blob") return null;
  const size = Number((await text(workspace, repo, ["cat-file", "-s", "--end-of-options", spec])).trim());
  const data = await git(workspace, repo, ["cat-file", "blob", "--end-of-options", spec], MAX_BLOB + 64 * 1024).catch(() => null);
  if (!data) return { size, binary: false, truncated: true, text: null };
  const head = data.subarray(0, Math.min(data.length, 8000));
  if (head.includes(0)) return { size, binary: true, truncated: false, text: null };
  const truncated = data.length > MAX_BLOB;
  return { size, binary: false, truncated, text: data.subarray(0, MAX_BLOB).toString("utf8") };
}

export interface Commit {
  sha: string;
  author: string;
  email: string;
  at: string;
  subject: string;
  body: string;
  parents: string[];
}

const FMT = "%H%x1f%an%x1f%ae%x1f%aI%x1f%P%x1f%s%x1f%b%x1e";

function parseCommits(out: string): Commit[] {
  return out
    .split("\x1e")
    .map((s) => s.replace(/^\n/, ""))
    .filter(Boolean)
    .map((rec) => {
      const [sha, author, email, at, parents, subject, body] = rec.split("\x1f");
      return { sha, author, email, at, subject, body: (body ?? "").trim(), parents: parents ? parents.split(" ") : [] };
    });
}

export async function log(workspace: string, repo: string, ref: string, opts: { path?: string; limit?: number; skip?: number } = {}): Promise<Commit[]> {
  const args = ["log", `--format=${FMT}`, `-n${opts.limit ?? 30}`, `--skip=${opts.skip ?? 0}`, "--end-of-options", qualify(ref)];
  if (opts.path) args.push("--", opts.path);
  return parseCommits(await text(workspace, repo, args).catch(() => ""));
}

export async function count(workspace: string, repo: string, ref: string): Promise<number> {
  return Number((await text(workspace, repo, ["rev-list", "--count", "--end-of-options", qualify(ref)]).catch(() => "0")).trim()) || 0;
}

export interface FileChange {
  path: string;
  oldPath: string | null;
  status: string;
  additions: number | null;
  deletions: number | null;
  hunks: string | null;
}

export interface CommitDetail extends Commit {
  files: FileChange[];
  truncated: boolean;
}

/** One commit with its per-file patch (against its first parent; root commits against empty). */
export async function commit(workspace: string, repo: string, sha: string): Promise<CommitDetail | null> {
  if (!SHA.test(sha)) return null;
  const head = parseCommits(await text(workspace, repo, ["show", "-s", `--format=${FMT}`, "--end-of-options", sha]).catch(() => ""))[0];
  if (!head) return null;
  const numstat = await text(workspace, repo, ["show", "--format=", "--numstat", "-M", "--root", "--end-of-options", sha]);
  const nameStatus = await text(workspace, repo, ["show", "--format=", "--name-status", "-M", "--root", "--end-of-options", sha]);
  const patchBuf = await git(workspace, repo, ["show", "--format=", "--patch", "--no-color", "--no-ext-diff", "-M", "--root", "--end-of-options", sha], MAX_OUT).catch(() => Buffer.from(""));
  const truncated = patchBuf.length > MAX_PATCH;
  const patch = patchBuf.subarray(0, MAX_PATCH).toString("utf8");

  const stats = numstat.split("\n").filter(Boolean).map((l) => l.split("\t"));
  const statuses = nameStatus.split("\n").filter(Boolean).map((l) => l.split("\t"));
  const chunks = patch.split(/^diff --git /m).slice(1);
  const files: FileChange[] = statuses.map((st, i) => {
    const status = st[0][0];
    const path = st[st.length - 1];
    const oldPath = status === "R" || status === "C" ? st[1] : null;
    const n = stats[i];
    const chunk = chunks[i];
    const at = chunk?.indexOf("\n@@");
    return {
      path,
      oldPath,
      status,
      additions: n && n[0] !== "-" ? Number(n[0]) : null,
      deletions: n && n[1] !== "-" ? Number(n[1]) : null,
      hunks: chunk && at !== undefined && at >= 0 ? chunk.slice(at + 1) : null,
    };
  });
  return { ...head, files, truncated };
}

export function readmeName(entries: TreeEntry[]): string | null {
  return entries.find((e) => e.type === "blob" && /^readme(\.(md|markdown|txt|rst))?$/i.test(e.name))?.name ?? null;
}
