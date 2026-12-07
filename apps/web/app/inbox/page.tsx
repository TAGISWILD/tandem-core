import type { Metadata } from "next";
import { Badge, Card, EmptyState } from "@tandem/cinnabar-ui";
import { inbox, requirePageSession } from "@/lib/app";
import { AppShell, PageHead } from "../app-shell";
import { Ago } from "../ui";
import { EnableNotifications, MarkRead } from "./inbox-client";

export const metadata: Metadata = { title: "Inbox · Tandem" };
export const dynamic = "force-dynamic";

/** Messages in any repo channel that @mention you, newest first. */
export default async function InboxPage() {
  const session = await requirePageSession("/inbox");
  const data = await inbox(session);
  return (
    <AppShell session={session} active="inbox">
      <PageHead title="Inbox" lead="When an agent or teammate @mentions you in a repository channel, it lands here." actions={<EnableNotifications />} />
      <MarkRead upto={data.latest} />
      <Card>
        {data.items.length ? (
          <ul className="list">
            {data.items.map((m) => (
              <li key={m.id} className={m.unread ? "list-row inbox-row is-unread" : "list-row inbox-row"}>
                <div className="list-row__main">
                  <span className="list-row__title">
                    {m.author} {m.authorKind === "agent" ? <Badge>agent</Badge> : null} {m.unread ? <Badge status="new">new</Badge> : null}
                  </span>
                  <p className="ch-body">{m.body}</p>
                  <div className="list-row__meta">
                    <a href={`/repos/${m.repo}/channel`} className="mono">
                      {m.repo}
                    </a>
                    <Ago at={m.at} />
                  </div>
                </div>
                <a className="cn-button cn-button--secondary cn-button--sm" href={`/repos/${m.repo}/channel`}>
                  Reply
                </a>
              </li>
            ))}
          </ul>
        ) : (
          <EmptyState title="Nothing for you yet" body="Agents call you here when they need a decision: they @mention you in a repo channel." />
        )}
      </Card>
    </AppShell>
  );
}
