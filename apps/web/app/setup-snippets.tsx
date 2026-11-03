"use client";

// Copy-paste setup instructions shared by the guide, repo pages and agents.

import { useEffect, useState } from "react";
import { CopyField } from "./ui";

type Os = "windows" | "unix";

export function InstallTabs({ origin }: { origin: string }) {
  const [os, setOs] = useState<Os>("windows");
  // Pick the visitor's OS after hydration, so server and client render alike.
  useEffect(() => {
    if (!/Win/i.test(navigator.userAgent)) setOs("unix");
  }, []);
  return (
    <div>
      <div className="tabs" role="tablist" aria-label="Your operating system">
        <button type="button" role="tab" className="tab" aria-selected={os === "windows"} onClick={() => setOs("windows")}>
          Windows
        </button>
        <button type="button" role="tab" className="tab" aria-selected={os === "unix"} onClick={() => setOs("unix")}>
          macOS / Linux
        </button>
      </div>
      <div className="steps-code" role="tabpanel">
        {os === "windows" ? (
          <CopyField label="1. In PowerShell, install the CLI (adds Node.js if needed)" value={`irm ${origin}/install.ps1 | iex`} />
        ) : (
          <CopyField label="1. In a terminal, install the CLI (needs Node.js 24+)" value={`curl -fsSL ${origin}/install.sh | sh`} />
        )}
        <CopyField label="2. Sign in (opens your browser)" value="tandem login" />
        <CopyField label="3. Check who you are" value="tandem whoami" />
      </div>
    </div>
  );
}

/** First push of a new repo by a person. Git asks for a password: a personal access token. */
export function FirstPush({ cloneUrl, repo }: { cloneUrl: string; repo: string }) {
  const [mode, setMode] = useState<"new" | "existing">("new");
  return (
    <div>
      <div className="tabs" role="tablist" aria-label="Starting point">
        <button type="button" role="tab" className="tab" aria-selected={mode === "new"} onClick={() => setMode("new")}>
          New project
        </button>
        <button type="button" role="tab" className="tab" aria-selected={mode === "existing"} onClick={() => setMode("existing")}>
          Existing project
        </button>
      </div>
      <div className="steps-code" role="tabpanel">
        {mode === "new" ? (
          <>
            <CopyField label="1. Clone the empty repository" value={`git clone ${cloneUrl}`} />
            <CopyField
              label="2. Add the line-ending rule Tandem requires on main, then commit"
              value={`cd ${repo}\nprintf '* text=auto eol=lf\\n' > .gitattributes\ngit add .gitattributes\ngit commit -m "Start ${repo}"`}
            />
            <CopyField label="3. Push" value="git push -u origin main" />
          </>
        ) : (
          <>
            <CopyField
              label="1. In your project, add the line-ending rule Tandem requires on main"
              value={`printf '* text=auto eol=lf\\n' >> .gitattributes\ngit add .gitattributes\ngit commit -m "Add Tandem line-ending rule"`}
            />
            <CopyField label="2. Add Tandem as a remote and push" value={`git remote add tandem ${cloneUrl}\ngit push -u tandem main`} />
          </>
        )}
        <p className="muted small">
          When git asks for a password, paste a personal access token from Settings (any username works). On the production server,{" "}
          <span className="mono">tandem login</span> sets this up for you.
        </p>
      </div>
    </div>
  );
}

/** How an agent connects: MCP for leases and design tokens, git for its staging branch. */
export function AgentSetup({ token, mcpUrl, gitOrigin, workspace, agentId }: { token: string; mcpUrl: string; gitOrigin: string; workspace: string; agentId: string }) {
  const [client, setClient] = useState<"claude" | "json" | "git">("claude");
  return (
    <div>
      <div className="tabs" role="tablist" aria-label="Agent client">
        <button type="button" role="tab" className="tab" aria-selected={client === "claude"} onClick={() => setClient("claude")}>
          Claude Code
        </button>
        <button type="button" role="tab" className="tab" aria-selected={client === "json"} onClick={() => setClient("json")}>
          Other MCP clients
        </button>
        <button type="button" role="tab" className="tab" aria-selected={client === "git"} onClick={() => setClient("git")}>
          Git pushes
        </button>
      </div>
      <div className="steps-code" role="tabpanel">
        {client === "claude" ? (
          <CopyField label="Run once in the agent's project" value={`claude mcp add --transport http tandem ${mcpUrl} --header "Authorization: Bearer ${token}"`} secret />
        ) : client === "json" ? (
          <CopyField
            label="Add to the client's MCP config"
            secret
            value={JSON.stringify({ mcpServers: { tandem: { type: "http", url: mcpUrl, headers: { Authorization: `Bearer ${token}` } } } }, null, 2)}
          />
        ) : (
          <>
            <CopyField label="Give the agent its token" value={`export TANDEM_TOKEN=${token}`} secret />
            <CopyField
              label="Agents push to their own staging branch; the merge queue checks and merges it into main"
              value={`git -c http.extraHeader="Authorization: Bearer $TANDEM_TOKEN" \\\n  push ${gitOrigin}/git/${workspace}/<repo>.git HEAD:refs/tandem/agents/${agentId}/<task-name>`}
            />
          </>
        )}
      </div>
    </div>
  );
}
