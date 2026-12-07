import { notFound } from "next/navigation";
import { Card } from "@tandem/cinnabar-ui";
import { blob, cleanPath, log } from "@/lib/git";
import { CodeView, LastCommit, Markdown } from "../../code-views";
import { Crumbs, RepoFrame, refQuery, repoContext } from "../../repo-frame";

export const dynamic = "force-dynamic";

type Props = { params: Promise<{ name: string; path: string[] }>; searchParams: Promise<Record<string, string | string[] | undefined>> };

export default async function BlobPage({ params, searchParams }: Props) {
  const { name, path: raw } = await params;
  const search = await searchParams;
  const path = cleanPath(raw);
  if (!path) notFound();
  const ctx = await repoContext(name, search, `/repos/${name}/blob/${raw.join("/")}`);
  if (!ctx.ref) notFound();
  const [file, last] = await Promise.all([
    blob(ctx.workspace, ctx.repo.name, ctx.ref, path),
    log(ctx.workspace, ctx.repo.name, ctx.ref, { path, limit: 1 }),
  ]);
  if (!file) notFound();
  const q = refQuery(ctx);
  const isMd = /\.(md|markdown)$/i.test(path);
  const showSource = !isMd || search.view === "source";
  const lines = file.text ? file.text.replace(/\n$/, "").split("\n").length : 0;
  const dir = path.split("/").slice(0, -1).join("/");
  const sep = q ? "&" : "?";

  return (
    <RepoFrame ctx={ctx} tab="code" crumbs={<Crumbs repo={name} path={path} at={ctx.ref} defaultBranch={ctx.refs.defaultBranch} />}>
      <section className="code-box">
        {last[0] ? <LastCommit repo={name} commit={last[0]} /> : null}
        <div className="code-box__head code-box__head--sub">
          <span className="small">
            {file.text != null ? `${lines} lines · ` : ""}
            {file.size.toLocaleString()} bytes
          </span>
          <span className="small code-box__links">
            {isMd ? (
              showSource ? (
                <a href={`/repos/${name}/blob/${raw.join("/")}${q}`}>Preview</a>
              ) : (
                <a href={`/repos/${name}/blob/${raw.join("/")}${q}${sep}view=source`}>Source</a>
              )
            ) : null}
            <a href={`/repos/${name}/commits${q}${sep}path=${encodeURIComponent(path)}`}>History</a>
          </span>
        </div>
        {file.binary ? (
          <Card>
            <p className="muted">Binary file, not shown.</p>
          </Card>
        ) : file.text == null ? (
          <p className="muted code-box__body">This file is too large to show.</p>
        ) : showSource ? (
          <CodeView text={file.text} path={path} />
        ) : (
          <div className="code-box__body">
            <Markdown source={file.text} repo={name} dir={dir} q={q} />
          </div>
        )}
        {file.truncated ? <p className="muted small code-box__body">Showing the first 1 MB.</p> : null}
      </section>
    </RepoFrame>
  );
}
