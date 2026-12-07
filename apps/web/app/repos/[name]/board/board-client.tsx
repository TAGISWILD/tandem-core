"use client";

import { useState } from "react";
import { Badge, Button, Card } from "@tandem/cinnabar-ui";
import type { LiveSession, PlanProposal } from "@/lib/app";
import { Ago, ConfirmButton, ErrorNote, useAction } from "../../../ui";

const STATUSES = [
  { value: "todo", label: "To do" },
  { value: "doing", label: "Doing" },
  { value: "done", label: "Done" },
  { value: "blocked", label: "Blocked" },
];

export function StatusPicker({ id, status, disabled }: { id: string; status: string; disabled: boolean }) {
  const { run, pending } = useAction();
  return (
    <select
      className={`bd-status is-${status}`}
      value={status}
      disabled={disabled || pending}
      aria-label="Status"
      onChange={(e) => void run("board.update", { item_id: id, status: e.target.value })}
    >
      {STATUSES.map((s) => (
        <option key={s.value} value={s.value}>
          {s.label}
        </option>
      ))}
    </select>
  );
}

export function RemoveItem({ id }: { id: string }) {
  const { run, pending } = useAction();
  return <ConfirmButton label="Remove" confirm="Remove" pending={pending} onConfirm={() => void run("board.delete", { item_id: id })} />;
}

export function AddItem({ repo, kind, parentId, label, compact }: { repo: string; kind: "phase" | "subphase" | "task"; parentId?: string; label: string; compact?: boolean }) {
  const [open, setOpen] = useState(false);
  const [title, setTitle] = useState("");
  const { run, pending, error } = useAction();
  if (!open) {
    return (
      <Button variant={compact ? "ghost" : "secondary"} size="sm" onClick={() => setOpen(true)}>
        + {label}
      </Button>
    );
  }
  return (
    <form
      className="bd-add"
      onSubmit={async (e) => {
        e.preventDefault();
        if (await run("board.add", { repo, kind, parent_id: parentId, title })) {
          setTitle("");
          setOpen(false);
        }
      }}
    >
      <input className="bd-add__input" value={title} onChange={(e) => setTitle(e.target.value)} placeholder={`${label.replace("Add ", "")} title`} maxLength={200} autoFocus required aria-label={label} />
      <Button type="submit" size="sm" loading={pending}>
        Add
      </Button>
      <Button variant="ghost" size="sm" onClick={() => setOpen(false)}>
        Cancel
      </Button>
      <ErrorNote error={error} />
    </form>
  );
}

type TreeNode = { title?: string; detail?: string; subphases?: TreeNode[]; tasks?: TreeNode[] };

function TreePreview({ nodes, depth = 0 }: { nodes: TreeNode[]; depth?: number }) {
  return (
    <ul className={depth ? "bd-tree bd-tree--nested" : "bd-tree"}>
      {nodes.map((n, i) => (
        <li key={i}>
          <span className={depth === 0 ? "bd-tree__phase" : ""}>{n.title}</span>
          {n.subphases?.length ? <TreePreview nodes={n.subphases} depth={depth + 1} /> : null}
          {n.tasks?.length ? <TreePreview nodes={n.tasks} depth={depth + 1} /> : null}
        </li>
      ))}
    </ul>
  );
}

export function PlanCard({ plan, canDecide }: { plan: PlanProposal; canDecide: boolean }) {
  const { run, pending, error } = useAction();
  return (
    <Card className="bd-plan" as="section" aria-label={`Proposed plan: ${plan.title}`}>
      <div className="bd-plan__head">
        <div>
          <p className="tour-kicker">
            Proposed by {plan.by}
            {plan.via && plan.via !== plan.by ? ` via ${plan.via}` : ""} · <Ago at={plan.at} />
          </p>
          <h3 className="bd-phase__title">{plan.title}</h3>
        </div>
        {canDecide ? (
          <div className="page-actions">
            <Button size="sm" loading={pending} onClick={() => void run("plan.decide", { plan_id: plan.id, accept: true })}>
              Accept into board
            </Button>
            <Button variant="ghost" size="sm" disabled={pending} onClick={() => void run("plan.decide", { plan_id: plan.id, accept: false })}>
              Reject
            </Button>
          </div>
        ) : (
          <Badge status="pending">Waiting for a maintainer</Badge>
        )}
      </div>
      {plan.summary ? <p className="muted small">{plan.summary}</p> : null}
      <TreePreview nodes={plan.tree as TreeNode[]} />
      <ErrorNote error={error} />
    </Card>
  );
}

const ICON: Record<string, string> = { completed: "✓", done: "✓", in_progress: "●", doing: "●", pending: "○", todo: "○" };

export function LiveSessionCard({ s, repo, canPropose }: { s: LiveSession; repo: string; canPropose: boolean }) {
  const [showThinking, setShowThinking] = useState(false);
  const { run, pending, error } = useAction();
  const done = s.plan.filter((p) => p.status === "completed" || p.status === "done").length;
  const fresh = Date.now() - new Date(s.at).getTime() < 5 * 60_000;
  return (
    <Card className="bd-live" as="article" aria-label={`${s.who} via ${s.source}`}>
      <div className="bd-live__head">
        <span className={fresh ? "bd-live__dot is-live" : "bd-live__dot"} aria-hidden="true" />
        <span className="bd-live__who">{s.who}</span>
        {s.source !== s.who ? <Badge>{s.source}</Badge> : null}
        <span className="bd-live__at">
          <Ago at={s.at} />
        </span>
      </div>
      {s.title ? <p className="bd-live__title">{s.title}</p> : null}
      {s.plan.length ? (
        <>
          <p className="muted small bd-live__count">
            {done} of {s.plan.length} steps
          </p>
          <ol className="bd-steps">
            {s.plan.map((p, i) => (
              <li key={i} className={`bd-step is-${p.status}`}>
                <span className="bd-step__icon" aria-hidden="true">
                  {ICON[p.status] ?? "○"}
                </span>
                <span>{p.step}</span>
              </li>
            ))}
          </ol>
        </>
      ) : null}
      {s.note ? <p className="bd-live__note">{s.note.length > 600 ? `${s.note.slice(0, 600)}…` : s.note}</p> : null}
      {s.thinking ? (
        <div>
          <Button variant="ghost" size="sm" onClick={() => setShowThinking(!showThinking)}>
            {showThinking ? "Hide reasoning" : "Show reasoning"}
          </Button>
          {showThinking ? <pre className="bd-live__thinking">{s.thinking}</pre> : null}
        </div>
      ) : null}
      {canPropose && s.plan.length ? (
        <Button variant="secondary" size="sm" loading={pending} onClick={() => void run("plan.from_progress", { repo, principal_id: s.principalId, source: s.source, session: s.session })}>
          Propose this as a plan
        </Button>
      ) : null}
      <ErrorNote error={error} />
    </Card>
  );
}

/** Puts a finished or stopped plan back in the queue for `tandem run`. */
export function RerunPlan({ id }: { id: string }) {
  const { run, pending } = useAction();
  return (
    <Button variant="ghost" size="sm" loading={pending} onClick={() => void run("plan.rerun", { plan_id: id })}>
      Run again
    </Button>
  );
}
