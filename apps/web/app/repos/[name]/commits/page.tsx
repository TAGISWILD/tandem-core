import { notFound } from "next/navigation";
import { cleanPath, log } from "@/lib/git";
import { CommitList } from "../code-views";
import { RepoFrame, repoContext } from "../repo-frame";

export const dynamic = "force-dynamic";

type Props = { params: Promise<{ name: string }>; searchParams: Promise<Record<string, string | string[] | undefined>> };
const PAGE = 30;

export default async function CommitsPage({ params, searchParams }: Props) {
  const { name } = await params;
  const search = await searchParams;
  const ctx = await repoContext(name, search, `/repos/${name}/commits`);
  const path = typeof search.path === "string" ? cleanPath(search.path) : "";
  if (path === null) notFound();
  const pageNo = Math.max(0, Number(search.page) || 0);
  const commits = ctx.ref ? await log(ctx.workspace, ctx.repo.name, ctx.ref, { path: path || undefined, limit: PAGE + 1, skip: pageNo * PAGE }) : [];
  const more = (p: number) => {
    const u = new URLSearchParams();
    if (ctx.ref && ctx.ref !== ctx.refs.defaultBranch) u.set("ref", ctx.ref);
    if (path) u.set("path", path);
    u.set("page", String(p));
    return `/repos/${name}/commits?${u}`;
  };
  return (
    <RepoFrame ctx={ctx} tab="commits" crumbs={path ? <span className="mono small">History of {path}</span> : undefined}>
      <section className="code-box code-box__body">
        <CommitList repo={name} commits={commits.slice(0, PAGE)} path={path || undefined} />
      </section>
      <div className="pager">
        {pageNo > 0 ? <a href={more(pageNo - 1)}>← Newer</a> : <span />}
        {commits.length > PAGE ? <a href={more(pageNo + 1)}>Older →</a> : null}
      </div>
    </RepoFrame>
  );
}
