import type { ReactNode } from "react";
import { notFound } from "next/navigation";
import { cloneUrl, repoDetail, requirePageSession, shellData, type RepoDetail } from "@/lib/app";
import { refs as gitRefs, validRef, type Refs } from "@/lib/git";
import type { Session } from "@/lib/session";
import { AppShell } from "../../app-shell";
import { CopyField } from "../../ui";
import { RefPicker } from "./repo-client";

export interface RepoContext {
  session: Session;
  workspace: string;
  repo: RepoDetail;
  refs: Refs;
  ref: string | null;
  cloneUrl: string;
}

type Search = Record<string, string | string[] | undefined>;

/** Resolves the repo under RLS (404 if not visible), then its refs on disk. */
export async function repoContext(name: string, search: Search, next: string): Promise<RepoContext> {
  const session = await requirePageSession(next);
  const [repo, shell] = await Promise.all([repoDetail(session, name), shellData(session)]);
  if (!repo) notFound();
  const refs = await gitRefs(shell.workspace.slug, repo.name);
  const asked = typeof search.ref === "string" ? search.ref : null;
  const ref = asked && validRef(asked) ? asked : refs.defaultBranch;
  return { session, workspace: shell.workspace.slug, repo, refs, ref, cloneUrl: cloneUrl(shell.workspace.slug, repo.name) };
}

export type RepoTab = "code" | "commits" | "board" | "channel" | "queue";

export function RepoFrame({ ctx, tab, children, crumbs }: { ctx: RepoContext; tab: RepoTab; children: ReactNode; crumbs?: ReactNode }) {
  const base = `/repos/${ctx.repo.name}`;
  const q = ctx.ref && ctx.ref !== ctx.refs.defaultBranch ? `?ref=${encodeURIComponent(ctx.ref)}` : "";
  const queued = ctx.repo.merges.filter((m) => m.status === "queued" || m.status === "running").length;
  return (
    <AppShell session={ctx.session} active="repos">
      <div className="repo-head">
        <h1 className="page-title repo-title">
          <a href="/repos" className="repo-title__ws">
            {ctx.workspace}
          </a>
          <span className="repo-title__sep">/</span>
          <a href={base}>{ctx.repo.name}</a>
        </h1>
        <div className="repo-clone">
          <CopyField value={ctx.cloneUrl} />
        </div>
      </div>
      <nav className="repo-tabs" aria-label="Repository">
        <a href={`${base}${q}`} className={tab === "code" ? "repo-tab is-active" : "repo-tab"}>
          Code
        </a>
        <a href={`${base}/commits${q}`} className={tab === "commits" ? "repo-tab is-active" : "repo-tab"}>
          Commits
        </a>
        <a href={`${base}/board`} className={tab === "board" ? "repo-tab is-active" : "repo-tab"}>
          Board
        </a>
        <a href={`${base}/channel`} className={tab === "channel" ? "repo-tab is-active" : "repo-tab"}>
          Channel
        </a>
        <a href={`${base}/queue`} className={tab === "queue" ? "repo-tab is-active" : "repo-tab"}>
          Merge queue{queued ? ` · ${queued}` : ""}
        </a>
      </nav>
      {ctx.refs.branches.length && (tab === "code" || tab === "commits") ? (
        <div className="repo-bar">
          <RefPicker current={ctx.ref ?? ""} branches={ctx.refs.branches} staging={ctx.refs.staging} />
          {crumbs ? <div className="crumbs">{crumbs}</div> : null}
        </div>
      ) : null}
      {children}
    </AppShell>
  );
}

/** repo / dir / dir / file, each a link. */
export function Crumbs({ repo, path, at, defaultBranch }: { repo: string; path: string; at: string; defaultBranch: string | null }) {
  const q = at !== defaultBranch ? `?ref=${encodeURIComponent(at)}` : "";
  const parts = path ? path.split("/") : [];
  return (
    <>
      <a href={`/repos/${repo}${q}`} className="mono">
        {repo}
      </a>
      {parts.map((p, i) => {
        const sub = parts.slice(0, i + 1).map(encodeURIComponent).join("/");
        return (
          <span key={sub}>
            <span className="crumbs__sep">/</span>
            {i === parts.length - 1 ? (
              <span className="mono">{p}</span>
            ) : (
              <a href={`/repos/${repo}/tree/${sub}${q}`} className="mono">
                {p}
              </a>
            )}
          </span>
        );
      })}
    </>
  );
}

export const refQuery = (ctx: RepoContext) => (ctx.ref && ctx.ref !== ctx.refs.defaultBranch ? `?ref=${encodeURIComponent(ctx.ref)}` : "");
