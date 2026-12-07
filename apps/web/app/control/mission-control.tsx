"use client";

// Mission Control: seeds from /api/dashboard/snapshot, then stays live on
// /api/events with a short-lived ticket (re-minted on every reconnect).

import { useCallback, useEffect, useRef, useState } from "react";
import { Avatar, Badge, Button, Card, EmptyState } from "@tandem/cinnabar-ui";
import {
  applyAuctionFrame, applyEvent, applyMachines, applyMergeRows, applyTelemetry, emptyState, isAuctionFrame, layoutDag, liveNodes, platformOf,
  type Envelope, type MergeItem, type MissionState, type NodeView, type Task, type TaskStage,
} from "@/lib/mission";
import { postJson } from "../post-json";

type Link = "connecting" | "live" | "reconnecting" | "offline";
type Principal = { id: string; display_name: string; kind: string };

export function MissionControl({ principalId }: { principalId: string }) {
  const [state, setState] = useState<MissionState>(emptyState);
  const [link, setLink] = useState<Link>("connecting");
  const [workspace, setWorkspace] = useState<{ slug: string; name: string }>();
  const [people, setPeople] = useState<Record<string, Principal>>({});
  const [, tick] = useState(0);
  const socket = useRef<WebSocket | null>(null);
  const attempts = useRef(0);
  const stopped = useRef(false);

  const update = useCallback((fn: (s: MissionState) => MissionState) => setState((s) => fn(structuredClone(s))), []);

  const connect = useCallback(async () => {
    if (stopped.current) return;
    try {
      const { ticket, path, subprotocol } = await postJson("/api/dashboard/ticket", {});
      const url = `${window.location.protocol === "https:" ? "wss" : "ws"}://${window.location.host}${path}`;
      const ws = new WebSocket(url, [subprotocol, `token.${ticket}`]);
      socket.current = ws;
      ws.onopen = () => {
        attempts.current = 0;
        setLink("live");
        ws.send(JSON.stringify({ op: "SUBSCRIBE", trace_id: "mission-control", payload: { topics: ["*", "telemetry"] } }));
      };
      ws.onmessage = (msg) => {
        const frame = JSON.parse(String(msg.data));
        if (isAuctionFrame(frame)) update((s) => applyAuctionFrame(s, frame));
        else if (frame.op === "EVENT" && isAuctionFrame(frame.payload)) update((s) => applyAuctionFrame(s, frame.payload));
        else if (frame.op === "EVENT") update((s) => applyEvent(s, frame.payload as Envelope));
        else if (frame.op === "TELEMETRY") update((s) => applyTelemetry(s, frame.payload));
        else if (frame.op === "ERROR" && frame.code === "SLOW_CONSUMER_RESYNC_REQUIRED") ws.close();
      };
      ws.onclose = () => scheduleReconnect();
    } catch {
      scheduleReconnect();
    }
    function scheduleReconnect() {
      if (stopped.current) return;
      attempts.current += 1;
      setLink(attempts.current > 5 ? "offline" : "reconnecting");
      setTimeout(connect, Math.min(30_000, 1000 * 2 ** attempts.current));
    }
  }, [update]);

  useEffect(() => {
    stopped.current = false;
    (async () => {
      const res = await fetch("/api/dashboard/snapshot");
      if (res.ok) {
        const snap = await res.json();
        setWorkspace(snap.workspace);
        setPeople(Object.fromEntries(snap.principals.map((p: Principal) => [p.id, p])));
        update((s) => {
          applyMergeRows(s, snap.merges);
          for (const e of snap.events) applyEvent(s, e);
          return s;
        });
      }
      connect();
    })();
    // CLI machines report every few seconds; poll them alongside node staleness.
    const machines = async () => {
      const r = await fetch("/api/dashboard/machines").catch(() => null);
      if (r?.ok) {
        const { machines: rows } = await r.json();
        update((s) => applyMachines(s, rows));
      }
    };
    void machines();
    const timer = setInterval(() => {
      tick((n) => n + 1);
      void machines();
    }, 5000);
    return () => {
      stopped.current = true;
      clearInterval(timer);
      socket.current?.close();
    };
  }, [connect, update]);

  const nameOf = (id: string) => people[id]?.display_name ?? (id === principalId ? "you" : id.slice(0, 8));
  const tasks = Object.values(state.tasks);
  const merges = Object.values(state.merges).sort((a, b) => b.id - a.id).slice(0, 12);
  const nodes = liveNodes(state);

  return (
    <div className="mc">
      <header className="mc-header">
        <div>
          <h1 className="title">
            Mission Control<span className="title-dot">.</span>
          </h1>
          <p className="muted">{workspace ? <span className="mono">{workspace.slug}</span> : "…"} · swarm tasks, fleet and merge queue, live</p>
        </div>
        <LinkBadge link={link} onRetry={() => { attempts.current = 0; setLink("connecting"); connect(); }} />
      </header>

      <div className="mc-grid">
        <Card title="Task DAG" className="mc-span-2">
          {tasks.length ? <TaskDag tasks={tasks} /> : <EmptyState title="No swarm tasks yet" body="Tasks appear here as the CNP arbiter publishes them." />}
        </Card>

        <Card title="Auctions">
          {tasks.length ? <Auctions tasks={tasks} /> : <EmptyState title="No auctions" body="Calls for proposals, bids and awards show up live." />}
        </Card>

        <Card title="Fleet">
          {nodes.length ? <Fleet nodes={nodes} /> : <EmptyState title="No machines connected" body={<>Machines appear while <span className="mono">tandem run</span> or <span className="mono">tandem watch</span> is running in a repo.</>} />}
        </Card>

        <Card title="Merge queue" className="mc-span-2">
          {merges.length ? <MergeQueue merges={merges} nameOf={nameOf} /> : <EmptyState title="Queue is empty" body="Agent pushes to refs/tandem/agents/* are gated and merged here." />}
        </Card>

        <Card title="Activity">
          {state.feed.length ? (
            <ol className="mc-feed">
              {state.feed.slice(0, 14).map((f) => (
                <li key={f.seq} className="mc-feed__item">
                  <span className="mono mc-feed__type">{f.type}</span>
                  <span>
                    <strong>{nameOf(f.actor)}</strong> {f.summary}
                  </span>
                </li>
              ))}
            </ol>
          ) : (
            <EmptyState title="Quiet so far" />
          )}
        </Card>
      </div>
    </div>
  );
}

function LinkBadge({ link, onRetry }: { link: Link; onRetry: () => void }) {
  const status = { live: "success", connecting: "pending", reconnecting: "pending", offline: "failed" } as const;
  return (
    <div className="mc-link" aria-live="polite">
      <Badge status={status[link]}>{link === "live" ? "Live" : link === "offline" ? "Offline" : "Connecting…"}</Badge>
      {link === "offline" ? <Button variant="secondary" size="sm" onClick={onRetry}>Reconnect</Button> : null}
    </div>
  );
}

// ── Task DAG ───────────────────────────────────────────────────────────

const COL_W = 212;
const ROW_H = 64;
const NODE_W = 188;
const NODE_H = 44;

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

function TaskDag({ tasks }: { tasks: Task[] }) {
  const { columns, edges } = layoutDag(tasks);
  const pos = new Map<string, { x: number; y: number }>();
  columns.forEach((col, ci) => col.forEach((t, ri) => pos.set(t.id, { x: ci * COL_W + 8, y: ri * ROW_H + 8 })));
  const width = columns.length * COL_W;
  const height = Math.max(...columns.map((c) => c.length)) * ROW_H + 8;
  return (
    <div className="mc-dag">
      <svg viewBox={`0 0 ${width} ${height}`} width={width} height={height} role="img" aria-label={`Task graph with ${tasks.length} tasks`}>
        {edges.map(([from, to]) => {
          const a = pos.get(from)!;
          const b = pos.get(to)!;
          const x1 = a.x + NODE_W;
          const y1 = a.y + NODE_H / 2;
          const x2 = b.x;
          const y2 = b.y + NODE_H / 2;
          const mid = (x1 + x2) / 2;
          return <path key={`${from}-${to}`} className="mc-edge" d={`M${x1},${y1} C${mid},${y1} ${mid},${y2} ${x2},${y2}`} />;
        })}
        {tasks.map((t) => {
          const p = pos.get(t.id)!;
          return (
            <g key={t.id} transform={`translate(${p.x},${p.y})`} className={`mc-node mc-node--${t.stage}`}>
              <title>{`${t.title} · ${t.stage}${t.winner ? ` · ${t.winner}` : ""}`}</title>
              <rect width={NODE_W} height={NODE_H} rx={12} />
              <text x={12} y={18} className="mc-node__title">{clip(t.title, 24)}</text>
              <text x={12} y={34} className="mc-node__stage">{clip(`${t.stage}${t.winner ? ` · ${t.winner}` : ""}`, 24)}</text>
            </g>
          );
        })}
      </svg>
    </div>
  );
}

// ── Auctions ───────────────────────────────────────────────────────────

const PIPELINE: Array<{ stage: TaskStage; label: string }> = [
  { stage: "cfp", label: "CFP" },
  { stage: "bidding", label: "Bidding" },
  { stage: "awarded", label: "Awarded" },
];
const RANK: Record<TaskStage, number> = { pending: 0, cfp: 1, bidding: 2, awarded: 3, running: 4, completed: 5, failed: 5 };

function Auctions({ tasks }: { tasks: Task[] }) {
  const recent = [...tasks].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).slice(0, 8);
  return (
    <ul className="mc-auctions">
      {recent.map((t) => (
        <li key={t.id} className="mc-auction">
          <div className="mc-auction__head">
            <span className="mc-auction__title">{t.title}</span>
            {t.stage === "failed" ? <Badge status="failed">failed</Badge> : t.stage === "completed" ? <Badge status="success">done</Badge> : null}
          </div>
          <ol className="mc-pipeline" aria-label={`Auction stage: ${t.stage}`}>
            {PIPELINE.map((p) => (
              <li key={p.stage} className={`mc-pipeline__step${RANK[t.stage] >= RANK[p.stage] ? " mc-pipeline__step--done" : ""}${t.stage === p.stage ? " mc-pipeline__step--current" : ""}`}>
                {p.label}
                {p.stage === "bidding" && t.proposals ? <span className="mono"> ×{t.proposals}</span> : null}
              </li>
            ))}
          </ol>
          {t.winner ? <span className="muted small">winner <span className="mono">{t.winner}</span></span> : null}
        </li>
      ))}
    </ul>
  );
}

// ── Fleet telemetry rings ──────────────────────────────────────────────

const PLATFORM_LABEL = { mac: "Mac", windows: "Windows", linux: "Linux", other: "Other" } as const;

function Fleet({ nodes }: { nodes: NodeView[] }) {
  const counts = nodes.reduce<Record<string, number>>((acc, n) => ((acc[platformOf(n.os)] = (acc[platformOf(n.os)] ?? 0) + 1), acc), {});
  return (
    <>
      <p className="mc-fleet__counts">
        {Object.entries(counts).map(([p, n]) => (
          <Badge key={p} mono>{`${PLATFORM_LABEL[p as keyof typeof PLATFORM_LABEL]} ${n}`}</Badge>
        ))}
      </p>
      <ul className="mc-fleet">
        {nodes.map((n) => (
          <li key={n.id} className="mc-fleet__node">
            <Ring node={n} />
            <div className="mc-fleet__meta">
              <span className="mono">{n.id}</span>
              <span className="muted small">
                {PLATFORM_LABEL[platformOf(n.os)]} · {n.arch} · CPU {Math.round(n.cpu)}% · RAM {Math.round(n.memory)}%
              </span>
              {n.owner || n.doing ? <span className="muted small">{[n.owner, n.doing].filter(Boolean).join(" · ")}</span> : null}
              {n.agents.length ? <span className="muted small">{n.agents.join(", ")}</span> : null}
            </div>
          </li>
        ))}
      </ul>
    </>
  );
}

function arc(radius: number, pct: number) {
  const c = 2 * Math.PI * radius;
  return { r: radius, strokeDasharray: `${(pct / 100) * c} ${c}` };
}

function Ring({ node }: { node: NodeView }) {
  const platform = platformOf(node.os);
  const hot = node.thermal === "serious" || node.thermal === "critical";
  return (
    <svg viewBox="0 0 64 64" width={64} height={64} className={`mc-ring mc-ring--${platform}${hot ? " mc-ring--hot" : ""}`}
      role="img" aria-label={`${PLATFORM_LABEL[platform]} ${node.id}: CPU ${Math.round(node.cpu)}%, memory ${Math.round(node.memory)}%`}>
      <circle cx={32} cy={32} r={28} className="mc-ring__track" />
      <circle cx={32} cy={32} {...arc(28, node.cpu)} className="mc-ring__cpu" transform="rotate(-90 32 32)" />
      <circle cx={32} cy={32} r={20} className="mc-ring__track" />
      <circle cx={32} cy={32} {...arc(20, node.memory)} className="mc-ring__mem" transform="rotate(-90 32 32)" />
      <text x={32} y={36} textAnchor="middle" className="mc-ring__label">{platform === "mac" ? "Mac" : platform === "windows" ? "Win" : platform === "linux" ? "Lnx" : "?"}</text>
    </svg>
  );
}

// ── Merge queue ────────────────────────────────────────────────────────

const MERGE_BADGE: Record<string, { status: "success" | "pending" | "failed" | "new"; label: string }> = {
  queued: { status: "new", label: "queued" },
  running: { status: "pending", label: "verifying" },
  merged: { status: "success", label: "merged" },
  rejected_compliance: { status: "failed", label: "compliance" },
  rejected_verify: { status: "failed", label: "verify failed" },
  conflict: { status: "failed", label: "conflict" },
  failed: { status: "failed", label: "error" },
  superseded: { status: "pending", label: "superseded" },
};

function MergeQueue({ merges, nameOf }: { merges: MergeItem[]; nameOf: (id: string) => string }) {
  return (
    <ul className="mc-queue">
      {merges.map((m) => {
        const badge = MERGE_BADGE[m.status] ?? { status: "pending" as const, label: m.status };
        const task = m.ref.split("/").slice(4).join("/") || m.ref;
        return (
          <li key={m.id} className="mc-queue__row">
            <Avatar name={nameOf(m.principalId)} size="sm" />
            <div className="mc-queue__main">
              <span className="mc-queue__who">
                {nameOf(m.principalId)} <span className="muted">·</span> <span className="mono">{task}</span>
              </span>
              <span className="mc-queue__detail small muted">
                <span className="mono">{m.sha.slice(0, 7)}</span>
                {m.violations ? <> · {m.violations} violation{m.violations === 1 ? "" : "s"}</> : null}
                {m.detail && m.status === "conflict" ? <> · <span className="mono">{m.detail}</span></> : null}
              </span>
            </div>
            <Badge status={badge.status}>{badge.label}</Badge>
          </li>
        );
      })}
    </ul>
  );
}
