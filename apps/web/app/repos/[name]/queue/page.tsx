import { Badge, Card, EmptyState } from "@tandem/cinnabar-ui";
import { Ago } from "../../../ui";
import { RepoFrame, repoContext } from "../repo-frame";

export const dynamic = "force-dynamic";

type Props = { params: Promise<{ name: string }>; searchParams: Promise<Record<string, string | string[] | undefined>> };

const STATUS: Record<string, { label: string; tone: "success" | "pending" | "failed" | "new" }> = {
  queued: { label: "Queued", tone: "pending" },
  running: { label: "Checking", tone: "pending" },
  merged: { label: "Merged", tone: "success" },
  rejected_compliance: { label: "Design rules", tone: "failed" },
  rejected_verify: { label: "Checks failed", tone: "failed" },
  conflict: { label: "Conflict", tone: "failed" },
  failed: { label: "Error", tone: "failed" },
  superseded: { label: "Superseded", tone: "new" },
};

export default async function QueuePage({ params, searchParams }: Props) {
  const { name } = await params;
  const ctx = await repoContext(name, await searchParams, `/repos/${name}/queue`);
  const repo = ctx.repo;
  return (
    <RepoFrame ctx={ctx} tab="queue">
      <div className="cols">
        <Card title="Merge requests">
          <p className="card-lead">Agent pushes to their staging branches land here. Each one is checked against the design rules, merged at the code-entity level, verified in a sandbox, then fast-forwarded onto main.</p>
          {repo.merges.length ? (
            <ul className="list">
              {repo.merges.map((m) => {
                const s = STATUS[m.status] ?? { label: m.status, tone: "new" as const };
                return (
                  <li key={m.id} className="list-row">
                    <div className="list-row__main">
                      <a className="list-row__title" href={`/repos/${name}/commit/${m.sha}`}>
                        #{m.id} <span className="mono small">{m.ref.replace(/^refs\/tandem\/agents\/[^/]+\//, "")}</span>
                      </a>
                      <div className="list-row__meta">
                        <span>{m.by}</span>
                        <span className="mono">{m.sha.slice(0, 7)}</span>
                        <Ago at={m.at} />
                        {m.reason ? <span>{m.reason}</span> : null}
                      </div>
                    </div>
                    <Badge status={s.tone}>{s.label}</Badge>
                  </li>
                );
              })}
            </ul>
          ) : (
            <EmptyState title="Nothing queued yet" body="When an agent pushes to refs/tandem/agents/<its id>/<task>, the merge request shows up here." />
          )}
        </Card>
        <Card title="Recent pushes">
          {repo.pushes.length ? (
            <ul className="list">
              {repo.pushes.map((p, i) => (
                <li key={i} className="list-row">
                  <div className="list-row__main">
                    <span className="list-row__title mono small">{p.ref.replace("refs/heads/", "").replace(/^refs\/tandem\/agents\/[^/]+\//, "staging/")}</span>
                    <div className="list-row__meta">
                      <span>{p.by}</span>
                      {/^0+$/.test(p.sha) ? <span>deleted</span> : <a className="mono" href={`/repos/${name}/commit/${p.sha}`}>{p.sha.slice(0, 7)}</a>}
                      <Ago at={p.at} />
                    </div>
                  </div>
                </li>
              ))}
            </ul>
          ) : (
            <EmptyState title="No pushes yet" />
          )}
        </Card>
      </div>
    </RepoFrame>
  );
}
