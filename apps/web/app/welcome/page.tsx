import type { Metadata } from "next";
import { atLeast, cloneUrl, gitOrigin, mcpUrl, onboarding, repos, requirePageSession, shellData } from "@/lib/app";
import { rpConfig } from "@/lib/rp";
import { AppShell } from "../app-shell";
import { Tour, type TourStep } from "./tour-client";

export const metadata: Metadata = { title: "Get started · Tandem" };
export const dynamic = "force-dynamic";

type SearchParams = Promise<Record<string, string | string[] | undefined>>;

const ORDER: TourStep[] = ["welcome", "repo", "cli", "push", "agent", "team", "done"];

/**
 * The out-of-box tour. New accounts land here after their first sign-in;
 * anyone can come back from the account menu. Progress is read from what
 * actually exists (repos, CLI sessions, pushes, agents, invites).
 */
export default async function WelcomePage({ searchParams }: { searchParams: SearchParams }) {
  const session = await requirePageSession("/welcome");
  const [tour, shell, list] = await Promise.all([onboarding(session), shellData(session), repos(session)]);
  const asked = (await searchParams).step;
  const firstOpen = ORDER.find((s) => s !== "welcome" && s !== "done" && !doneFor(s, tour)) ?? "done";
  const start: TourStep =
    typeof asked === "string" && (ORDER as string[]).includes(asked) ? (asked as TourStep) : tour.done === 0 ? "welcome" : firstOpen;
  const repo = list[0]?.name ?? null;

  return (
    <AppShell session={session} active="welcome">
      <Tour
        start={start}
        tour={tour}
        me={{ name: shell.me.name, githubLogin: shell.me.githubLogin }}
        workspace={shell.workspace}
        role={session.role}
        can={{ repo: atLeast(session.role, "maintainer"), agent: atLeast(session.role, "maintainer"), invite: atLeast(session.role, "admin") }}
        repo={repo ? { name: repo, cloneUrl: cloneUrl(shell.workspace.slug, repo) } : null}
        env={{ origin: rpConfig().origin, mcpUrl: mcpUrl(), gitOrigin: gitOrigin(), workspace: shell.workspace.slug }}
      />
    </AppShell>
  );
}

function doneFor(step: TourStep, t: Awaited<ReturnType<typeof onboarding>>): boolean {
  return { repo: t.hasRepo, cli: t.hasCli, push: t.hasPush, agent: t.hasAgent, team: t.hasTeam }[step as "repo"] ?? false;
}
