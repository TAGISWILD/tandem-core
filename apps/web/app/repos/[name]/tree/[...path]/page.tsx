import { notFound } from "next/navigation";
import { cleanPath, log, tree } from "@/lib/git";
import { FileList } from "../../code-views";
import { Crumbs, RepoFrame, refQuery, repoContext } from "../../repo-frame";

export const dynamic = "force-dynamic";

type Props = { params: Promise<{ name: string; path: string[] }>; searchParams: Promise<Record<string, string | string[] | undefined>> };

export default async function TreePage({ params, searchParams }: Props) {
  const { name, path: raw } = await params;
  const path = cleanPath(raw);
  if (!path) notFound();
  const ctx = await repoContext(name, await searchParams, `/repos/${name}/tree/${raw.join("/")}`);
  if (!ctx.ref) notFound();
  const [entries, last] = await Promise.all([
    tree(ctx.workspace, ctx.repo.name, ctx.ref, path),
    log(ctx.workspace, ctx.repo.name, ctx.ref, { path, limit: 1 }),
  ]);
  if (!entries) notFound();
  const q = refQuery(ctx);
  const parent = path.includes("/") ? `/repos/${name}/tree/${path.split("/").slice(0, -1).map(encodeURIComponent).join("/")}${q}` : `/repos/${name}${q}`;
  return (
    <RepoFrame ctx={ctx} tab="code" crumbs={<Crumbs repo={name} path={path} at={ctx.ref} defaultBranch={ctx.refs.defaultBranch} />}>
      <FileList repo={name} entries={entries} q={q} last={last[0] ?? null} />
      <p className="small">
        <a href={parent}>← Up one level</a>
      </p>
    </RepoFrame>
  );
}
