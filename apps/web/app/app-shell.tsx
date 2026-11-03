import type { ReactNode } from "react";
import { onboarding, shellData, unreadMentions } from "@/lib/app";
import type { Session } from "@/lib/session";
import { AccountMenu, InboxLink, WorkspaceSwitcher } from "./shell-client";
import "./app.css";

const NAV = [
  { href: "/control", key: "control", label: "Overview" },
  { href: "/repos", key: "repos", label: "Repositories" },
  { href: "/agents", key: "agents", label: "Agents" },
  { href: "/members", key: "members", label: "Members" },
  { href: "/settings", key: "settings", label: "Settings" },
] as const;

export type NavKey = (typeof NAV)[number]["key"] | "welcome" | "inbox";

/** The signed-in frame: brand, workspace switcher, navigation, account. */
export async function AppShell({ session, active, children }: { session: Session; active: NavKey; children: ReactNode }) {
  const [shell, tour, unread] = await Promise.all([shellData(session), onboarding(session), unreadMentions(session)]);
  const showTour = !tour.dismissed && tour.done < tour.total;

  return (
    <div className="app">
      <header className="app-top">
        <div className="app-top__row">
          <a href="/control" className="app-brand" aria-label="Tandem home">
            Tandem<span className="title-dot">.</span>
          </a>
          <WorkspaceSwitcher current={shell.workspace} workspaces={shell.workspaces} />
          <div className="app-top__spacer" />
          <InboxLink initial={unread} active={active === "inbox"} />
          <AccountMenu name={shell.me.name} githubLogin={shell.me.githubLogin} avatarUrl={shell.me.avatarUrl} />
        </div>
        <nav className="app-nav" aria-label="Main">
          {NAV.map((n) => (
            <a key={n.key} href={n.href} className={n.key === active ? "app-nav__link is-active" : "app-nav__link"} aria-current={n.key === active ? "page" : undefined}>
              {n.label}
            </a>
          ))}
          {showTour ? (
            <a href="/welcome" className={active === "welcome" ? "app-nav__link app-nav__tour is-active" : "app-nav__link app-nav__tour"}>
              Get started · {tour.done}/{tour.total}
            </a>
          ) : null}
        </nav>
      </header>
      <main className="app-main">{children}</main>
    </div>
  );
}

export function PageHead({ title, lead, actions }: { title: string; lead?: ReactNode; actions?: ReactNode }) {
  return (
    <div className="page-head">
      <div>
        <h1 className="page-title">{title}</h1>
        {lead ? <p className="page-lead">{lead}</p> : null}
      </div>
      {actions ? <div className="page-actions">{actions}</div> : null}
    </div>
  );
}
