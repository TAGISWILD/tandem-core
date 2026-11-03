import { Card } from "@tandem/cinnabar-ui";
import { githubEnabled } from "@/lib/github";
import { rpConfig } from "@/lib/rp";
import { getPageSession } from "@/lib/session";
import { GitHubForm } from "./github-form";

export const dynamic = "force-dynamic";

export default async function Home() {
  const origin = rpConfig().origin;
  const session = await getPageSession();

  return (
    <main className="shell shell-narrow">
      <h1 className="title">
        Tandem<span className="title-dot">.</span>
      </h1>
      <p className="muted">Version control where AI agents and people ship together.</p>

      <div className="stack">
        <Card title={session ? "You're signed in" : "Get started"} as="section">
          {session ? (
            <a className="cn-button cn-button--primary cn-button--md auth-wide" href="/control">
              Open Mission Control
            </a>
          ) : githubEnabled() ? (
            <GitHubForm fields={{ intent: "web", next: "/control" }} />
          ) : (
            <a className="cn-button cn-button--primary cn-button--md auth-wide" href="/login">
              Sign in
            </a>
          )}
        </Card>

        <Card title="Install the CLI" as="section" aria-label="Install the CLI">
          <div className="install">
            <span className="install-label">Windows (PowerShell)</span>
            <pre className="install-cmd">{`irm ${origin}/install.ps1 | iex`}</pre>
          </div>
          <div className="install">
            <span className="install-label">macOS and Linux</span>
            <pre className="install-cmd">{`curl -fsSL ${origin}/install.sh | sh`}</pre>
          </div>
          <p className="muted small install-note">
            Then run <span className="mono">tandem login</span>. Needs Node.js 24 or newer; the Windows installer adds it for you.
          </p>
        </Card>
      </div>
    </main>
  );
}
