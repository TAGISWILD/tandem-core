import type { Metadata } from "next";
import { agents, members, onboarding, repos, requirePageSession } from "@/lib/app";
import { Avatar, Card } from "@tandem/cinnabar-ui";
import { Ago } from "../ui";
import { AppShell } from "../app-shell";
import { TourChecklist } from "../welcome/checklist";
import { MissionControl } from "./mission-control";
import "./mission.css";

export const metadata: Metadata = { title: "Mission Control · Tandem" };
export const dynamic = "force-dynamic";

/** Swarm Mission Control: tasks and auctions, the fleet, and the merge queue, live. */
export default async function ControlPage() {
  const session = await requirePageSession("/control");
  const [tour, repoList, people, agentList] = await Promise.all([onboarding(session), repos(session), members(session), agents(session)]);
  return (
    <AppShell session={session} active="control">
      {!tour.dismissed && tour.done < tour.total ? <TourChecklist tour={tour} /> : null}
      <div className="ws-summary">
        <Card title="Repositories">
          {repoList.length ? (
            <ul className="list">
              {repoList.slice(0, 4).map((r) => (
                <li key={r.id} className="list-row">
                  <div className="list-row__main">
                    <a className="list-row__title mono small" href={`/repos/${r.name}`}>{r.name}</a>
                    <span className="list-row__meta">pushed <Ago at={r.lastPushAt} /></span>
                  </div>
                </li>
              ))}
            </ul>
          ) : (
            <p className="muted small"><a href="/repos">Create your first repository</a></p>
          )}
        </Card>
        <Card title={`People · ${people.members.length}`}>
          <div className="avatars">
            {people.members.slice(0, 8).map((m) => (
              <Avatar key={m.id} name={m.name} src={m.avatarUrl ?? undefined} size="sm" />
            ))}
          </div>
          <p className="muted small"><a href="/members">Manage members</a></p>
        </Card>
        <Card title={`Agents · ${agentList.length}`}>
          {agentList.length ? (
            <ul className="list">
              {agentList.slice(0, 4).map((a) => (
                <li key={a.id} className="list-row">
                  <div className="list-row__main">
                    <span className="list-row__title small">{a.name}</span>
                    <span className="list-row__meta">active <Ago at={a.lastUsedAt} /></span>
                  </div>
                </li>
              ))}
            </ul>
          ) : (
            <p className="muted small"><a href="/agents">Connect an agent</a></p>
          )}
        </Card>
      </div>
      <MissionControl principalId={session.principalId} />
    </AppShell>
  );
}
