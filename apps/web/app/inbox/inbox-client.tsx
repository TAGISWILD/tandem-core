"use client";

import { useEffect, useState } from "react";
import { Button } from "@tandem/cinnabar-ui";
import { postJson } from "../post-json";

/** Opening the inbox marks everything up to the newest mention as read. */
export function MarkRead({ upto }: { upto: number }) {
  useEffect(() => {
    if (upto > 0) void postJson("/api/app/inbox.read", { upto }).catch(() => {});
  }, [upto]);
  return null;
}

export function EnableNotifications() {
  const [state, setState] = useState<"unknown" | "default" | "granted" | "denied" | "unsupported">("unknown");
  useEffect(() => {
    setState("Notification" in window ? Notification.permission : "unsupported");
  }, []);
  if (state === "unknown" || state === "unsupported") return null;
  if (state === "granted") return <span className="muted small">Desktop notifications on</span>;
  if (state === "denied") return <span className="muted small">Notifications are blocked in your browser settings</span>;
  return (
    <Button variant="secondary" size="sm" onClick={async () => setState(await Notification.requestPermission())}>
      Notify me on this computer
    </Button>
  );
}
