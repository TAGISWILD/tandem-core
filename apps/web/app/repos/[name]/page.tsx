import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { Badge, Card, EmptyState } from "@tandem/cinnabar-ui";
import { cloneUrl, repoDetail, requirePageSession, shellData } from "@/lib/app";
import { AppShell, PageHead } from "../../app-shell";
import { FirstPush } from "../../setup-snippets";
import { Ago, CopyField } from "../../ui";

export const dynamic = "force-dynamic";

type Params = Promise<{ name: string }>;

export async function generateMetadata({ params }: { params: Params }): Promise<Metadata> {
  return { title: `${(await params).name} · Tandem` };
}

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

export default async function RepoPage({ params }: { params: Params }) {
  const { name } = await params;
  const session = await requirePageSession(`/repos/${name}`);
  const [repo, shell] = await Promise.all([repoDetail(session, name), shellData(session)]);
  if (!repo) notFound();
  const url = cloneUrl(shell.workspace.slug, repo.name);

  return (
    <AppShell session={session} active="repos">
      <PageHead title={`${shell.workspace.slug}/${repo.name}`} lead={<>Created <Ago at={repo.createdAt} /></>} />
      <div className="cols">
        <div className="stack-lg">
          <Card title="Merge queue">
            <p className="card-lead">Agent pushes to their staging branches land here. Each one is checked against the design rules, merged at the code-entity level, verified in a sandbox, then fast-forwarded onto main.</p>
            {repo.merges.length ? (
              <ul className="list">
                {repo.merges.map((m) => {
                  const s = STATUS[m.status] ?? { label: m.status, tone: "new" as const };
                  return (
                    <li key={m.id} className="list-row">
                      <div className="list-row__main">
                        <span className="list-row__title">
                          #{m.id} <span className="mono small">{m.ref.replace("refs/tandem/agents/", "").split("/").slice(1).join("/") || m.ref}</span>
                        </span>
                        <div className="list-row__meta">
                          <span>{m.by}</span>
                          <span className="mono">{m.sha.slice(0, 8)}</span>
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
                      <span className="list-row__title mono small">{p.ref.replace("refs/heads/", "")}</span>
                      <div className="list-row__meta">
                        <span>{p.by}</span>
                        <span className="mono">{p.sha.slice(0, 8)}</span>
                        <Ago at={p.at} />
                      </div>
                    </div>
                  </li>
                ))}
              </ul>
            ) : (
              <EmptyState title="No pushes yet" body="Push your first commit using the steps on this page." />
            )}
          </Card>
        </div>
        <div className="stack-lg">
          <Card title="Clone">
            <CopyField value={url} />
          </Card>
          <Card title={repo.pushes.length ? "Push more code" : "Push your first commit"}>
            <FirstPush cloneUrl={url} repo={repo.name} />
          </Card>
          <Card title="Let an agent work here">
            <p className="card-lead">Create an agent on the Agents page. It gets its own token, can claim code entities over MCP, and pushes to its own staging branch.</p>
            <a className="cn-button cn-button--secondary cn-button--md" href="/agents">
              Set up an agent
            </a>
          </Card>
        </div>
      </div>
    </AppShell>
  );
}
