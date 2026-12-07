import type { Metadata } from "next";
import { Card, EmptyState } from "@tandem/cinnabar-ui";
import { atLeast, members, requirePageSession } from "@/lib/app";
import { AppShell, PageHead } from "../app-shell";
import { InviteForm, InviteRow, MemberRow } from "./members-client";

export const metadata: Metadata = { title: "Members · Tandem" };
export const dynamic = "force-dynamic";

export default async function MembersPage() {
  const session = await requirePageSession("/members");
  const data = await members(session);
  const isAdmin = atLeast(session.role, "admin");
  const isOwner = session.role === "owner";

  return (
    <AppShell session={session} active="members">
      <PageHead
        title="Members"
        lead="People in this workspace and what they can do. Agents are managed on the Agents page."
      />
      <div className="cols">
        <Card title={`${data.members.length} ${data.members.length === 1 ? "person" : "people"}`}>
          <ul className="list">
            {data.members.map((m) => (
              <MemberRow
                key={m.id}
                member={m}
                isSelf={m.id === session.principalId}
                canManage={isOwner || (isAdmin && (m.role === "maintainer" || m.role === "viewer"))}
                roles={isOwner ? ["owner", "admin", "maintainer", "viewer"] : ["maintainer", "viewer"]}
              />
            ))}
          </ul>
        </Card>
        <div className="stack-lg">
          {isAdmin ? (
            <Card title="Invite people">
              <p className="card-lead">Make a link and send it to them. They continue with GitHub and join with the role you pick. Each link works once.</p>
              <InviteForm roles={isOwner ? ["maintainer", "admin", "viewer", "owner"] : ["maintainer", "admin", "viewer"]} />
            </Card>
          ) : null}
          {isAdmin ? (
            <Card title="Pending invites">
              {data.invites.length ? (
                <ul className="list">
                  {data.invites.map((i) => (
                    <InviteRow key={i.id} invite={i} />
                  ))}
                </ul>
              ) : (
                <EmptyState title="No pending invites" />
              )}
            </Card>
          ) : null}
          <Card title="Roles">
            <ul className="list">
              <li className="list-row"><div className="list-row__main"><span className="list-row__title">Owner</span><span className="list-row__meta">Everything, including other owners and deleting people.</span></div></li>
              <li className="list-row"><div className="list-row__main"><span className="list-row__title">Admin</span><span className="list-row__meta">Invites people, manages maintainers and viewers, renames the workspace.</span></div></li>
              <li className="list-row"><div className="list-row__main"><span className="list-row__title">Maintainer</span><span className="list-row__meta">Creates repositories and agents, pushes code.</span></div></li>
              <li className="list-row"><div className="list-row__main"><span className="list-row__title">Viewer</span><span className="list-row__meta">Reads code and watches Mission Control.</span></div></li>
            </ul>
          </Card>
        </div>
      </div>
    </AppShell>
  );
}
