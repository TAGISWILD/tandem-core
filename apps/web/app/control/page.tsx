import type { Metadata } from "next";
import { onboarding, requirePageSession } from "@/lib/app";
import { AppShell } from "../app-shell";
import { TourChecklist } from "../welcome/checklist";
import { MissionControl } from "./mission-control";
import "./mission.css";

export const metadata: Metadata = { title: "Mission Control · Tandem" };
export const dynamic = "force-dynamic";

/** Swarm Mission Control: tasks and auctions, the fleet, and the merge queue, live. */
export default async function ControlPage() {
  const session = await requirePageSession("/control");
  const tour = await onboarding(session);
  return (
    <AppShell session={session} active="control">
      {!tour.dismissed && tour.done < tour.total ? <TourChecklist tour={tour} /> : null}
      <MissionControl principalId={session.principalId} />
    </AppShell>
  );
}
