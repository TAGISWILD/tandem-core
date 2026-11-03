import type { Metadata } from "next";
import { Card, EmptyState } from "@tandem/cinnabar-ui";
import { atLeast, cloneUrl, repos, requirePageSession, shellData } from "@/lib/app";
import { AppShell, PageHead } from "../app-shell";
import { Ago } from "../ui";
import { CreateRepo } from "./repos-client";

export const metadata: Metadata = { title: "Repositories · Tandem" };
export const dynamic = "force-dynamic";

export default async function ReposPage() {
  const session = await requirePageSession("/repos");
  const [list, shell] = await Promise.all([repos(session), shellData(session)]);
  const canCreate = atLeast(session.role, "maintainer");

  return (
    <AppShell session={session} active="repos">
      <PageHead
        title="Repositories"
        lead="Git repositories people and agents share. People push to main; agents push to staging branches that the merge queue checks and merges."
      />
      <div className="stack-lg">
        {canCreate ? (
          <Card title="New repository">
            <CreateRepo workspace={shell.workspace.slug} />
          </Card>
        ) : null}
        <Card title={`${list.length} ${list.length === 1 ? "repository" : "repositories"}`}>
          {list.length ? (
            <ul className="list">
              {list.map((r) => (
                <li key={r.id} className="list-row">
                  <div className="list-row__main">
                    <a className="list-row__title mono" href={`/repos/${r.name}`}>
                      {shell.workspace.slug}/{r.name}
                    </a>
                    <div className="list-row__meta">
                      <span>
                        Last push <Ago at={r.lastPushAt} />
                      </span>
                      <span>{r.merged} merged</span>
                      {r.queued ? <span>{r.queued} in queue</span> : null}
                      {r.rejected ? <span>{r.rejected} rejected</span> : null}
                    </div>
                  </div>
                  <span className="muted small mono list-row__clone">{cloneUrl(shell.workspace.slug, r.name)}</span>
                </li>
              ))}
            </ul>
          ) : (
            <EmptyState
              title="No repositories yet"
              body={canCreate ? "Create one above, then push your code to it." : "Ask a maintainer or owner to create one."}
            />
          )}
        </Card>
      </div>
    </AppShell>
  );
}
