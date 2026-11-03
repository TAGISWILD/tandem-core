import { Card } from "@tandem/cinnabar-ui";
import type { Onboarding } from "@/lib/app";
import { DismissTour } from "./tour-client";

export const TOUR_STEPS = [
  { key: "hasRepo", step: "repo", label: "Create a repository" },
  { key: "hasCli", step: "cli", label: "Install the CLI and sign in" },
  { key: "hasPush", step: "push", label: "Push your first commit" },
  { key: "hasAgent", step: "agent", label: "Connect an AI agent" },
  { key: "hasTeam", step: "team", label: "Invite your team" },
] as const;

/** The "Get started" card on Mission Control until the tour is done or dismissed. */
export function TourChecklist({ tour }: { tour: Onboarding }) {
  return (
    <Card className="tour-card" as="section" aria-label="Get started">
      <div className="tour-card-head">
        <h2 className="section-title">
          Get started · {tour.done} of {tour.total}
        </h2>
        <DismissTour />
      </div>
      <Progress done={tour.done} total={tour.total} />
      <ul className="checklist">
        {TOUR_STEPS.map((s) => {
          const done = tour[s.key];
          return (
            <li key={s.key} className={done ? "checklist__item is-done" : "checklist__item"}>
              <StepDot done={done} />
              <a href={`/welcome?step=${s.step}`}>{s.label}</a>
            </li>
          );
        })}
      </ul>
    </Card>
  );
}

export function Progress({ done, total }: { done: number; total: number }) {
  return (
    <div className="progress" role="progressbar" aria-valuemin={0} aria-valuemax={total} aria-valuenow={done} aria-label="Setup progress">
      {Array.from({ length: total }, (_, i) => (
        <span key={i} className={i < done ? "progress__seg is-done" : "progress__seg"} />
      ))}
    </div>
  );
}

export function StepDot({ done, n }: { done: boolean; n?: number }) {
  return (
    <span className="tour-step__dot" aria-hidden="true">
      {done ? "✓" : (n ?? "")}
    </span>
  );
}
