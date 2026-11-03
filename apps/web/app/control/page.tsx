import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { getPageSession } from "@/lib/session";
import { MissionControl } from "./mission-control";
import "./mission.css";

export const metadata: Metadata = { title: "Mission Control · Tandem" };
export const dynamic = "force-dynamic";

/** Swarm Mission Control: tasks and auctions, the fleet, and the merge queue, live. */
export default async function ControlPage() {
  const session = await getPageSession();
  if (!session) redirect("/login?next=/control");
  return <MissionControl principalId={session.principalId} />;
}
