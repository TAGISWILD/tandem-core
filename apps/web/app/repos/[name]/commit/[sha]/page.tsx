import { notFound } from "next/navigation";
import { commit } from "@/lib/git";
import { Ago } from "../../../../ui";
import { Diff } from "../../code-views";
import { RepoFrame, repoContext } from "../../repo-frame";

export const dynamic = "force-dynamic";

type Props = { params: Promise<{ name: string; sha: string }>; searchParams: Promise<Record<string, string | string[] | undefined>> };

export default async function CommitPage({ params, searchParams }: Props) {
  const { name, sha } = await params;
  const ctx = await repoContext(name, await searchParams, `/repos/${name}/commit/${sha}`);
  const c = await commit(ctx.workspace, ctx.repo.name, sha.toLowerCase());
  if (!c) notFound();
  const add = c.files.reduce((n, f) => n + (f.additions ?? 0), 0);
  const del = c.files.reduce((n, f) => n + (f.deletions ?? 0), 0);
  return (
    <RepoFrame ctx={ctx} tab="commits">
      <section className="code-box commit-head">
        <div className="code-box__body">
          <h2 className="commit-head__subject">{c.subject || "(no message)"}</h2>
          {c.body ? <pre className="commit-head__body">{c.body}</pre> : null}
          <div className="list-row__meta">
            <span>
              <strong>{c.author}</strong> committed <Ago at={c.at} />
            </span>
            <span className="mono">{c.sha}</span>
            {c.parents.map((p) => (
              <span key={p}>
                parent{" "}
                <a className="mono" href={`/repos/${name}/commit/${p}`}>
                  {p.slice(0, 7)}
                </a>
              </span>
            ))}
            <a href={`/repos/${name}?ref=${c.sha}`}>Browse files</a>
          </div>
        </div>
      </section>
      <p className="small diff-summary">
        {c.files.length} {c.files.length === 1 ? "file" : "files"} changed · <span className="diff__add">+{add}</span> <span className="diff__del">−{del}</span>
      </p>
      <div className="stack-lg">
        {c.files.map((f) => (
          <Diff key={f.path} file={f} />
        ))}
      </div>
      {c.truncated ? <p className="muted small">The diff is large; only the first 512 KB is shown.</p> : null}
    </RepoFrame>
  );
}
