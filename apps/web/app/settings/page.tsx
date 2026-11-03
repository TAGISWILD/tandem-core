import type { Metadata } from "next";
import { Avatar, Card, EmptyState } from "@tandem/cinnabar-ui";
import { account, atLeast, requirePageSession, shellData } from "@/lib/app";
import { githubEnabled } from "@/lib/github";
import { AppShell, PageHead } from "../app-shell";
import { GitHubForm } from "../github-form";
import { CreatePat, PasskeyRow, RenameWorkspace, TokenRow } from "./settings-client";

export const metadata: Metadata = { title: "Settings · Tandem" };
export const dynamic = "force-dynamic";

const KIND: Record<string, string> = { cli_session: "CLI", pat: "Access token", web_session: "Browser" };

export default async function SettingsPage() {
  const session = await requirePageSession("/settings");
  const [shell, data] = await Promise.all([shellData(session), account(session)]);
  const pats = data.tokens.filter((t) => t.kind === "pat");
  const sessions = data.tokens.filter((t) => t.kind !== "pat");

  return (
    <AppShell session={session} active="settings">
      <PageHead title="Settings" lead="Your account, how you sign in, and the tokens that act as you." />
      <div className="cols">
        <div className="stack-lg">
          <Card title="Personal access tokens">
            <p className="card-lead">Use one as the password when git asks, or as a Bearer token for MCP. They work in this workspace only and act with your role.</p>
            <CreatePat />
            {pats.length ? (
              <ul className="list">
                {pats.map((t) => (
                  <TokenRow key={t.id} token={t} kind={KIND[t.kind]} />
                ))}
              </ul>
            ) : null}
          </Card>
          <Card title="Signed-in devices">
            {sessions.length ? (
              <ul className="list">
                {sessions.map((t) => (
                  <TokenRow key={t.id} token={t} kind={KIND[t.kind]} />
                ))}
              </ul>
            ) : (
              <EmptyState title="No other sessions" />
            )}
          </Card>
        </div>
        <div className="stack-lg">
          <Card title="Account">
            <div className="list-row account-row">
              <Avatar name={shell.me.name} src={shell.me.avatarUrl ?? undefined} size="lg" />
              <div className="list-row__main">
                <span className="list-row__title">{shell.me.name}</span>
                <span className="list-row__meta">{shell.me.githubLogin ? <span className="mono">GitHub @{shell.me.githubLogin}</span> : "No GitHub account linked"}</span>
              </div>
            </div>
            {!shell.me.githubLogin && githubEnabled() ? (
              <GitHubForm fields={{ intent: "web", next: "/settings", link: "1" }} label="Link GitHub" variant="secondary" />
            ) : null}
          </Card>
          <Card title="Passkeys">
            <p className="card-lead">Sign in with Touch ID, Windows Hello or a security key instead of GitHub.</p>
            {data.passkeys.length ? (
              <ul className="list">
                {data.passkeys.map((p) => (
                  <PasskeyRow key={p.id} passkey={p} />
                ))}
              </ul>
            ) : null}
            <a className="cn-button cn-button--secondary cn-button--md" href="/register">
              Add a passkey
            </a>
          </Card>
          <Card title="Workspace">
            <p className="card-lead">
              <span className="mono">{shell.workspace.slug}</span> · you are {session.role === "admin" || session.role === "owner" ? "an" : "a"} {session.role}
            </p>
            {atLeast(session.role, "admin") ? <RenameWorkspace current={shell.workspace.name} /> : null}
            <p className="muted small">
              To leave this workspace, use the <a href="/members">Members</a> page.
            </p>
          </Card>
        </div>
      </div>
    </AppShell>
  );
}
