import { Card } from "@tandem/cinnabar-ui";

const routes = [
  { path: "/", owner: "Web control plane" },
  { path: "/api/events", owner: "Event stream (WebSocket)" },
  { path: "/git/", owner: "Git Smart HTTP" },
  { path: "/mcp/", owner: "Model Context Protocol" },
];

export default function Home() {
  return (
    <main className="shell">
      <h1 className="title">
        Tandem<span className="title-dot">.</span>
      </h1>
      <p className="muted">Control plane, Phase 1. Agent workspaces arrive in later phases.</p>
      <Card aria-label="Ingress routes" as="section">
        <ul className="routes">
          {routes.map((r) => (
            <li key={r.path} className="route">
              <span className="mono">{r.path}</span>
              <span className="muted">{r.owner}</span>
            </li>
          ))}
        </ul>
      </Card>
    </main>
  );
}
