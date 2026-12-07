"use client";

import { useEffect, useRef, useState } from "react";
import { postJson } from "./post-json";
import { Avatar, Button, Input } from "@tandem/cinnabar-ui";
import { useAction, ErrorNote } from "./ui";

/** Switch workspace (a new session for that workspace) or create one. */
export function WorkspaceSwitcher({ current, workspaces }: { current: { slug: string; name: string }; workspaces: { slug: string; role: string }[] }) {
  const [open, setOpen] = useState(false);
  const [creating, setCreating] = useState(false);
  const [name, setName] = useState("");
  const { run, pending, error } = useAction<{ slug: string }>();
  const ref = useOutsideClose(open, () => setOpen(false));

  async function go(action: string, body: Record<string, unknown>) {
    const out = await run(action, body, { refresh: false });
    if (out) window.location.assign(action === "workspace.create" ? "/welcome" : "/control");
  }

  return (
    <div className="menu" ref={ref}>
      <button type="button" className="ws-button" aria-haspopup="true" aria-expanded={open} onClick={() => setOpen(!open)}>
        <span className="ws-button__name">{current.name}</span>
        <span className="ws-button__slug mono">{current.slug}</span>
        <span aria-hidden="true" className="ws-button__caret">▾</span>
      </button>
      {open ? (
        <div className="menu-pop" role="menu">
          <p className="menu-label">Workspaces</p>
          {workspaces.map((w) => (
            <button
              key={w.slug}
              type="button"
              role="menuitem"
              className={w.slug === current.slug ? "menu-item is-current" : "menu-item"}
              disabled={pending || w.slug === current.slug}
              onClick={() => go("workspace.switch", { slug: w.slug })}
            >
              <span className="mono">{w.slug}</span>
              <span className="menu-item__meta">{w.role}</span>
            </button>
          ))}
          <div className="menu-sep" />
          {creating ? (
            <form
              className="form menu-form"
              onSubmit={(e) => {
                e.preventDefault();
                void go("workspace.create", { name });
              }}
            >
              <Input label="New workspace name" value={name} onChange={(e) => setName(e.target.value)} required maxLength={80} autoFocus />
              <ErrorNote error={error} />
              <Button type="submit" size="sm" loading={pending}>
                Create workspace
              </Button>
            </form>
          ) : (
            <button type="button" role="menuitem" className="menu-item" onClick={() => setCreating(true)}>
              + New workspace
            </button>
          )}
          {!creating ? <ErrorNote error={error} /> : null}
        </div>
      ) : null}
    </div>
  );
}

export function AccountMenu({ name, githubLogin, avatarUrl }: { name: string; githubLogin: string | null; avatarUrl: string | null }) {
  const [open, setOpen] = useState(false);
  const { run, pending } = useAction();
  const ref = useOutsideClose(open, () => setOpen(false));

  async function signOut() {
    await run("session.logout", {}, { refresh: false });
    window.location.assign("/login");
  }

  return (
    <div className="menu menu--right" ref={ref}>
      <button type="button" className="account-button" aria-haspopup="true" aria-expanded={open} onClick={() => setOpen(!open)} aria-label="Account">
        <Avatar name={name} src={avatarUrl ?? undefined} size="sm" />
      </button>
      {open ? (
        <div className="menu-pop" role="menu">
          <div className="menu-who">
            <span>{name}</span>
            {githubLogin ? <span className="menu-item__meta mono">@{githubLogin}</span> : null}
          </div>
          <div className="menu-sep" />
          <a role="menuitem" className="menu-item" href="/settings">
            Account settings
          </a>
          <a role="menuitem" className="menu-item" href="/welcome">
            Getting started guide
          </a>
          <button type="button" role="menuitem" className="menu-item" onClick={signOut} disabled={pending}>
            Sign out
          </button>
        </div>
      ) : null}
    </div>
  );
}

function useOutsideClose(open: boolean, close: () => void) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) close();
    };
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && close();
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open, close]);
  return ref;
}

/**
 * Inbox link with the unread-mention count, refreshed every 15 s. When a new
 * mention arrives and desktop notifications are allowed, shows one.
 */
export function InboxLink({ initial, active }: { initial: number; active: boolean }) {
  const [count, setCount] = useState(initial);
  const latest = useRef<number | null>(null);
  useEffect(() => {
    let stop = false;
    const tick = async () => {
      try {
        const r = (await postJson("/api/app/inbox.count", {})) as { n: number; latest: number | null; last: { author: string; repo: string; body: string } | null };
        if (stop) return;
        setCount(r.n);
        if (latest.current !== null && r.latest && r.latest > latest.current && r.last && "Notification" in window && Notification.permission === "granted") {
          new Notification(`${r.last.author} mentioned you in ${r.last.repo}`, { body: r.last.body, tag: `tandem-${r.latest}` });
        }
        latest.current = r.latest ?? latest.current ?? 0;
      } catch {
        // signed out or offline; try again next tick
      }
    };
    void tick();
    const id = setInterval(tick, 15_000);
    return () => {
      stop = true;
      clearInterval(id);
    };
  }, []);
  return (
    <a href="/inbox" className={active ? "inbox-link is-active" : "inbox-link"} aria-label={count ? `Inbox, ${count} unread` : "Inbox"}>
      Inbox
      {count ? <span className="inbox-link__n">{count > 99 ? "99+" : count}</span> : null}
    </a>
  );
}
