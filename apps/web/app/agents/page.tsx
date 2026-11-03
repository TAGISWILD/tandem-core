import type { Metadata } from "next";
import { Card, EmptyState } from "@tandem/cinnabar-ui";
import { agents, atLeast, gitOrigin, mcpUrl, members, requirePageSession, shellData } from "@/lib/app";
import { AppShell, PageHead } from "../app-shell";
import { AgentRow, CreateAgent } from "./agents-client";

export const metadata: Metadata = { title: "Agents · Tandem" };
export const dynamic = "force-dynamic";

export default async function AgentsPage() {
  const session = await requirePageSession("/agents");
  const [list, shell, people] = await Promise.all([agents(session), shellData(session), members(session)]);
  const owners = people.members.filter((m) => atLeast(m.role, "maintainer")).map((m) => ({ id: m.id, name: m.name }));
  const canManage = atLeast(session.role, "maintainer");
  const env = { mcpUrl: mcpUrl(), gitOrigin: gitOrigin(), workspace: shell.workspace.slug };

  return (
    <AppShell session={session} active="agents">
      <PageHead
        title="Agents"
        lead="AI agents that work in this workspace. Each one has its own identity and tokens, claims the code entities it edits, and pushes to its own staging branch for the merge queue."
      />
      <div className="cols">
        <Card title={`${list.length} ${list.length === 1 ? "agent" : "agents"}`}>
          {list.length ? (
            <ul className="list">
              {list.map((a) => (
                <AgentRow key={a.id} agent={a} canManage={canManage} me={session.principalId} isAdmin={atLeast(session.role, "admin")} owners={owners} {...env} />
              ))}
            </ul>
          ) : (
            <EmptyState title="No agents yet" body={canManage ? "Create one to connect Claude Code, Gemini, or any MCP client." : "Ask a maintainer to add one."} />
          )}
        </Card>
        <div className="stack-lg">
          {canManage ? (
            <Card title="New agent">
              <CreateAgent {...env} />
            </Card>
          ) : null}
          <Card title="What an agent can do">
            <ul className="list">
              <li className="list-row"><div className="list-row__main"><span className="list-row__title">Claim code entities</span><span className="list-row__meta">Leases over MCP stop two agents editing the same function at once.</span></div></li>
              <li className="list-row"><div className="list-row__main"><span className="list-row__title">Use the design system</span><span className="list-row__meta">Cinnabar tokens and component blueprints come from MCP, so its UI passes the design rules.</span></div></li>
              <li className="list-row"><div className="list-row__main"><span className="list-row__title">Run on its owner&apos;s machine</span><span className="list-row__meta">Each agent belongs to a person. Only their <span className="mono">tandem run</span> wakes it for @mentions and starts plans it proposed.</span></div></li>
              <li className="list-row"><div className="list-row__main"><span className="list-row__title">Ship through the queue</span><span className="list-row__meta">It pushes to refs/tandem/agents/&lt;id&gt;/*, never to main. The merge queue checks and merges.</span></div></li>
            </ul>
          </Card>
        </div>
      </div>
    </AppShell>
  );
}
