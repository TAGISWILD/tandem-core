"use client";

import { useState, type ReactNode } from "react";
import { useRouter } from "next/navigation";
import { Button, Card } from "@tandem/cinnabar-ui";
import type { Onboarding } from "@/lib/app";
import { CreateAgent } from "../agents/agents-client";
import { InviteForm } from "../members/members-client";
import { CreateRepo } from "../repos/repos-client";
import { CreatePat } from "../settings/settings-client";
import { FirstPush, InstallTabs } from "../setup-snippets";
import { useAction } from "../ui";

export type TourStep = "welcome" | "repo" | "cli" | "push" | "agent" | "team" | "done";

const STEPS: { key: TourStep; label: string; flag?: keyof Onboarding }[] = [
  { key: "welcome", label: "How Tandem works" },
  { key: "repo", label: "Create a repository", flag: "hasRepo" },
  { key: "cli", label: "Install the CLI", flag: "hasCli" },
  { key: "push", label: "Push your first commit", flag: "hasPush" },
  { key: "agent", label: "Connect an agent", flag: "hasAgent" },
  { key: "team", label: "Invite your team", flag: "hasTeam" },
  { key: "done", label: "You're set" },
];

interface Props {
  start: TourStep;
  tour: Onboarding;
  me: { name: string; githubLogin: string | null };
  workspace: { slug: string; name: string };
  role: string;
  can: { repo: boolean; agent: boolean; invite: boolean };
  repo: { name: string; cloneUrl: string } | null;
  env: { origin: string; mcpUrl: string; gitOrigin: string; workspace: string };
}

export function Tour(props: Props) {
  const [step, setStep] = useState<TourStep>(props.start);
  const i = STEPS.findIndex((s) => s.key === step);
  const go = (to: TourStep) => {
    setStep(to);
    window.history.replaceState(null, "", `/welcome?step=${to}`);
    window.scrollTo({ top: 0 });
  };
  const next = () => go(STEPS[Math.min(i + 1, STEPS.length - 1)].key);
  const back = () => go(STEPS[Math.max(i - 1, 0)].key);
  const isDone = (s: (typeof STEPS)[number]) => (s.flag ? Boolean(props.tour[s.flag]) : false);

  return (
    <div className="tour">
      <ol className="tour-steps" aria-label="Setup steps">
        {STEPS.map((s) => (
          <li key={s.key}>
            <button
              type="button"
              className={[s.key === step ? "tour-step is-active" : "tour-step", isDone(s) ? "is-done" : ""].join(" ")}
              aria-current={s.key === step ? "step" : undefined}
              onClick={() => go(s.key)}
            >
              <span className="tour-step__dot" aria-hidden="true">
                {isDone(s) ? "✓" : s.flag ? STEPS.filter((x) => x.flag).indexOf(s) + 1 : s.key === "done" ? "★" : "i"}
              </span>
              <span>{s.label}</span>
            </button>
          </li>
        ))}
      </ol>

      <Card as="section" className="tour-panel" aria-live="polite">
        <Panel {...props} step={step} />
        <div className="tour-nav">
          {i > 0 ? (
            <Button variant="ghost" onClick={back}>
              Back
            </Button>
          ) : (
            <span />
          )}
          {step === "done" ? <Finish /> : <Button onClick={next}>{STEPS[i].flag && !isDone(STEPS[i]) ? "Skip for now" : "Continue"}</Button>}
        </div>
      </Card>
    </div>
  );
}

function Head({ n, title, children, done }: { n: number; title: string; children: ReactNode; done?: boolean }) {
  return (
    <>
      <p className="tour-kicker">
        Step {n} of 5{done ? " · done" : ""}
      </p>
      <h1 className="tour-title">{title}</h1>
      <p className="tour-body">{children}</p>
      {done ? <p className="tour-done">✓ Done. Continue when you're ready.</p> : null}
    </>
  );
}

/** Re-reads progress from the server (for steps finished outside the browser). */
function CheckAgain({ label = "I've done this, check again" }: { label?: string }) {
  const router = useRouter();
  const [checking, setChecking] = useState(false);
  return (
    <Button
      variant="secondary"
      loading={checking}
      onClick={() => {
        setChecking(true);
        router.refresh();
        setTimeout(() => setChecking(false), 800);
      }}
    >
      {label}
    </Button>
  );
}

function Panel({ step, tour, me, workspace, role, can, repo, env }: Props & { step: TourStep }) {
  switch (step) {
    case "welcome":
      return (
        <>
          <p className="tour-kicker">Welcome{me.githubLogin ? `, @${me.githubLogin}` : ""}</p>
          <h1 className="tour-title">Version control where agents and people ship together</h1>
          <p className="tour-body">
            You're in <span className="mono">{workspace.slug}</span>
            {role === "owner" ? ", your own workspace" : ` as a ${role}`}. Here is how the pieces fit, then five short steps to get your first change merged.
          </p>
          <ul className="concepts">
            <Concept title="Workspace" body="Your team's home: people, agents and repositories. Everything is private to it." />
            <Concept title="Repositories" body="Plain git over HTTPS. People push to main; agents push to staging branches." />
            <Concept title="Agents" body="Claude, Gemini or any MCP client, each with its own identity, token and audit trail." />
            <Concept title="Leases" body="Before editing a function, an agent claims it, so two agents never fight over the same code." />
            <Concept title="Merge queue" body="Checks every agent change: design rules, an entity-level merge, a sandboxed build, then main." />
            <Concept title="Mission Control" body="Watch tasks, agents, machines and the queue live." />
          </ul>
        </>
      );

    case "repo":
      return (
        <>
          <Head n={1} title="Create a repository" done={tour.hasRepo}>
            A repository holds your code. It's ordinary git, so your editor and tools keep working.
          </Head>
          {tour.hasRepo && repo ? (
            <p className="tour-body">
              Your repository is <a href={`/repos/${repo.name}`} className="mono">{workspace.slug}/{repo.name}</a>. You can make more on the Repositories page.
            </p>
          ) : can.repo ? (
            <CreateRepo workspace={workspace.slug} onCreated={() => undefined} />
          ) : (
            <p className="notice">Your role ({role}) can't create repositories. Ask a maintainer or owner, or skip this step.</p>
          )}
        </>
      );

    case "cli":
      return (
        <>
          <Head n={2} title="Install the CLI and sign in" done={tour.hasCli}>
            The <span className="mono">tandem</span> command signs you in from the terminal and sets up git credentials, so pushes just work.
          </Head>
          <InstallTabs origin={env.origin} />
          <p className="tour-body">
            Prefer not to install anything? Create a personal access token instead and use it as your git password.
          </p>
          <CreatePat />
          {!tour.hasCli ? <CheckAgain label="I've signed in, check again" /> : null}
        </>
      );

    case "push":
      return (
        <>
          <Head n={3} title="Push your first commit" done={tour.hasPush}>
            Get code into Tandem the way you always do with git.
          </Head>
          {repo ? <FirstPush cloneUrl={repo.cloneUrl} repo={repo.name} /> : <p className="notice">Create a repository first (step 1).</p>}
          {!tour.hasPush && repo ? <CheckAgain label="I've pushed, check again" /> : null}
        </>
      );

    case "agent":
      return (
        <>
          <Head n={4} title="Connect an AI agent" done={tour.hasAgent}>
            Give an agent its own identity. It talks to Tandem over MCP to claim code and read the design system, and ships through the merge queue.
          </Head>
          {can.agent ? (
            <CreateAgent mcpUrl={env.mcpUrl} gitOrigin={env.gitOrigin} workspace={env.workspace} />
          ) : (
            <p className="notice">Your role ({role}) can't create agents. Ask a maintainer, or skip this step.</p>
          )}
        </>
      );

    case "team":
      return (
        <>
          <Head n={5} title="Invite your team" done={tour.hasTeam}>
            Send teammates a link. They continue with GitHub and land in this workspace with the role you choose.
          </Head>
          {can.invite ? (
            <InviteForm roles={role === "owner" ? ["maintainer", "admin", "viewer", "owner"] : ["maintainer", "admin", "viewer"]} />
          ) : (
            <p className="notice">Only admins and owners invite people. You can skip this step.</p>
          )}
        </>
      );

    case "done":
      return (
        <>
          <p className="tour-kicker">All set</p>
          <h1 className="tour-title">{tour.done === tour.total ? "You're ready to ship" : `${tour.done} of ${tour.total} steps done`}</h1>
          <p className="tour-body">
            {tour.done === tour.total
              ? "Your repository, CLI, agent and team are connected. Mission Control shows everything as it happens."
              : "You can finish the rest any time: open this guide again from your account menu."}
          </p>
          <ul className="checklist">
            {STEPS.filter((s) => s.flag).map((s) => (
              <li key={s.key} className={tour[s.flag!] ? "checklist__item is-done" : "checklist__item"}>
                <span className="tour-step__dot" aria-hidden="true">
                  {tour[s.flag!] ? "✓" : ""}
                </span>
                <span>{s.label}</span>
              </li>
            ))}
          </ul>
        </>
      );
  }
}

function Concept({ title, body }: { title: string; body: string }) {
  return (
    <li className="concept">
      <p className="concept__title">{title}</p>
      <p className="concept__body">{body}</p>
    </li>
  );
}

function Finish() {
  const { run, pending } = useAction();
  return (
    <Button
      loading={pending}
      onClick={async () => {
        await run("onboarding.dismiss", { dismissed: true }, { refresh: false });
        window.location.assign("/control");
      }}
    >
      Go to Mission Control
    </Button>
  );
}

export function DismissTour() {
  const { run, pending } = useAction();
  return (
    <Button variant="ghost" size="sm" loading={pending} onClick={() => void run("onboarding.dismiss", { dismissed: true })}>
      Hide
    </Button>
  );
}
