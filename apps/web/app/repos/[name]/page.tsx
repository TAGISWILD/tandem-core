import type { Metadata } from "next";
import { Card } from "@tandem/cinnabar-ui";
import { blob, count, log, readmeName, tree } from "@/lib/git";
import { FirstPush } from "../../setup-snippets";
import { FileList, Markdown } from "./code-views";
import { RepoFrame, refQuery, repoContext } from "./repo-frame";

export const dynamic = "force-dynamic";

type Props = { params: Promise<{ name: string }>; searchParams: Promise<Record<string, string | string[] | undefined>> };

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  return { title: `${(await params).name} · Tandem` };
}

export default async function RepoCode({ params, searchParams }: Props) {
  const { name } = await params;
  const ctx = await repoContext(name, await searchParams, `/repos/${name}`);

  if (!ctx.ref) {
    return (
      <RepoFrame ctx={ctx} tab="code">
        <Card title="This repository is empty">
          <p className="card-lead">Push your first commit and the code shows up here.</p>
          <FirstPush cloneUrl={ctx.cloneUrl} repo={ctx.repo.name} />
        </Card>
      </RepoFrame>
    );
  }

  const [entries, last, commits] = await Promise.all([
    tree(ctx.workspace, ctx.repo.name, ctx.ref, ""),
    log(ctx.workspace, ctx.repo.name, ctx.ref, { limit: 1 }),
    count(ctx.workspace, ctx.repo.name, ctx.ref),
  ]);
  const readme = entries ? readmeName(entries) : null;
  const readmeBlob = readme ? await blob(ctx.workspace, ctx.repo.name, ctx.ref, readme) : null;
  const q = refQuery(ctx);

  return (
    <RepoFrame
      ctx={ctx}
      tab="code"
      crumbs={
        <a href={`/repos/${ctx.repo.name}/commits${q}`} className="small">
          {commits} {commits === 1 ? "commit" : "commits"}
        </a>
      }
    >
      {entries ? (
        <div className="stack-lg">
          <FileList repo={ctx.repo.name} entries={entries} q={q} last={last[0] ?? null} />
          {readmeBlob?.text ? (
            <section className="code-box">
              <div className="code-box__head">
                <span className="mono">{readme}</span>
              </div>
              <div className="code-box__body">
                {/\.(md|markdown)$/i.test(readme!) ? (
                  <Markdown source={readmeBlob.text} repo={ctx.repo.name} dir="" q={q} />
                ) : (
                  <pre className="md-pre">{readmeBlob.text}</pre>
                )}
              </div>
            </section>
          ) : null}
        </div>
      ) : (
        <Card>
          <p className="muted">That branch doesn't exist.</p>
        </Card>
      )}
    </RepoFrame>
  );
}
