// Mission Control state: a pure reducer over event envelopes and telemetry
// frames, shared by the server snapshot and the live /api/events socket.
// No React, no I/O, so it's unit-tested directly (test/mission.test.ts).

/** Event types Mission Control reduces (lib/mission.ts). */
export const MISSION_EVENT_TYPES = [
  "task.created", "task.claimed", "task.completed", "task.failed",
  "cnp.cfp_broadcast", "cnp.proposal_submitted", "cnp.contract_awarded", "cnp.contract_rejected",
  "merge.queued", "merge.completed", "merge.rejected", "merge.conflict", "merge.failed",
  "verification.started", "verification.passed", "verification.failed",
  "compliance.violation", "upstream.promoted", "upstream.updated", "upstream.echo_ignored", "upstream.failed",
  // Workspace activity: pushes, repos, people, agents and their leases.
  "git.ref.updated", "repo.created", "workspace.created", "auth.principal_joined", "member.role_changed",
  "member.removed", "invite.created", "entity.claimed", "entity.released", "entity.lease_expired",
  // Collaboration: repo channels, the feature board and live agent plans.
  "channel.message", "board.plan_proposed", "board.plan_accepted", "board.plan_rejected", "board.item_added",
  "board.item_updated", "board.item_removed", "agent.progress",
  "board.plan_started", "board.plan_finished", "board.plan_failed",
];

export type TaskStage = "pending" | "cfp" | "bidding" | "awarded" | "running" | "completed" | "failed";
export type MergeStatus =
  | "queued" | "running" | "merged" | "rejected_compliance" | "rejected_verify" | "conflict" | "failed" | "superseded";

export interface Envelope {
  seq: number | string;
  stream: string;
  type: string;
  actor_id: string;
  payload: Record<string, any>;
  occurred_at: string;
}

export interface Task {
  id: string;
  title: string;
  dependsOn: string[];
  stage: TaskStage;
  proposals: number;
  winner?: string;
  updatedAt: string;
}

export interface MergeItem {
  id: number;
  ref: string;
  sha: string;
  principalId: string;
  status: MergeStatus;
  violations: number;
  detail?: string;
  updatedAt: string;
}

export interface NodeView {
  id: string;
  os: string;
  arch: string;
  cpu: number;
  memory: number;
  gpu: number;
  thermal: string;
  agents: string[];
  lastSeen: number;
  /** From `tandem run` / `tandem watch`: whose machine, and what it's doing. */
  owner?: string;
  doing?: string;
}

export interface FeedItem {
  seq: number;
  type: string;
  summary: string;
  at: string;
  /** Who did it; the UI resolves the name. */
  actor: string;
}

export interface MissionState {
  /** Live auction frames already applied (they arrive both raw and wrapped). */
  seenFrames: string[];
  tasks: Record<string, Task>;
  merges: Record<string, MergeItem>;
  nodes: Record<string, NodeView>;
  feed: FeedItem[];
  lastSeq: number;
}

export const emptyState = (): MissionState => ({ seenFrames: [], tasks: {}, merges: {}, nodes: {}, feed: [], lastSeq: 0 });

const FEED_LIMIT = 40;
/** Nodes that stop heartbeating (TTL in events-gw is 10s) fade out. */
export const NODE_STALE_MS = 15_000;

const STAGE_ORDER: TaskStage[] = ["pending", "cfp", "bidding", "awarded", "running", "completed", "failed"];
/** Events can arrive out of order across streams; a task never moves backwards. */
function advance(t: Task, to: TaskStage): TaskStage {
  if (t.stage === "completed" || t.stage === "failed") return t.stage;
  return STAGE_ORDER.indexOf(to) > STAGE_ORDER.indexOf(t.stage) ? to : t.stage;
}

function task(s: MissionState, id: string, at: string): Task {
  return (s.tasks[id] ??= { id, title: id, dependsOn: [], stage: "pending", proposals: 0, updatedAt: at });
}

function merge(s: MissionState, p: Record<string, any>, at: string): MergeItem | undefined {
  const id = Number(p.merge_request_id);
  if (!Number.isFinite(id)) return undefined;
  return (s.merges[id] ??= {
    id, ref: p.ref ?? "", sha: p.sha ?? "", principalId: p.principal_id ?? "", status: "queued", violations: 0, updatedAt: at,
  });
}

const short = (sha: string) => (sha ?? "").slice(0, 7);
const agentOf = (ref: string) => ref.replace(/^refs\/tandem\/agents\/[^/]+\//, "").replace(/^refs\/tandem\/upstream\/[^/]+\//, "upstream:");

function summarize(e: Envelope): string {
  const p = e.payload ?? {};
  switch (e.type) {
    case "task.created": return `task ${p.title ?? p.task_id} created`;
    case "cnp.cfp_broadcast": return `call for proposals on ${p.task_id}`;
    case "cnp.proposal_submitted": return `bid from ${p.node_id} on ${p.task_id}`;
    case "cnp.contract_awarded": return `${p.task_id} awarded to ${p.node_id}`;
    case "task.claimed": return `${p.task_id} started on ${p.node_id ?? "a node"}`;
    case "task.completed": return `${p.task_id} completed`;
    case "task.failed": return `${p.task_id} failed`;
    case "verification.passed": return `sandbox passed ${short(p.sha)}`;
    case "verification.started": return `verifying ${short(p.sha)}`;
    case "merge.queued": return `${agentOf(p.ref)} queued ${short(p.sha)}`;
    case "merge.completed": return `merged ${short(p.sha)} into main`;
    case "merge.rejected": return `rejected ${short(p.sha)} (${String(p.status ?? "").replace("rejected_", "")})`;
    case "merge.conflict": return `conflict on ${short(p.sha)}`;
    case "compliance.violation": return `${p.violation?.rule} in ${p.violation?.file}:${p.violation?.line}`;
    case "verification.failed": return `verification failed for ${short(p.sha)}`;
    case "upstream.promoted": return `milestone ${p.milestone} promoted upstream`;
    case "upstream.echo_ignored": return `upstream echo ignored`;
    case "git.ref.updated": {
      const ref = String(p.ref ?? "");
      const where = ref.startsWith("refs/heads/") ? ref.slice(11) : ref.startsWith("refs/tandem/agents/") ? "a staging branch" : ref;
      return /^0+$/.test(String(p.new_oid ?? "")) ? `deleted ${where}` : `pushed ${short(p.new_oid)} to ${where}`;
    }
    case "repo.created": return `created repository ${p.name}`;
    case "workspace.created": return `created the workspace`;
    case "auth.principal_joined": return p.role === "agent" ? `added agent ${p.name ?? ""}`.trim() : `joined as ${p.role}`;
    case "member.role_changed": return `changed a role from ${p.from} to ${p.to}`;
    case "member.removed": return `removed a ${p.role}`;
    case "invite.created": return `invited a new ${p.role}`;
    case "entity.claimed": return `claimed ${p.entity_key ?? "an entity"}`;
    case "entity.released": return `released ${p.entity_key ?? "an entity"}`;
    case "entity.lease_expired": return `lease expired on ${p.entity_key ?? "an entity"}`;
    case "channel.message": return `said: ${String(p.preview ?? "").slice(0, 120)}`;
    case "board.plan_proposed": return `proposed a plan: ${p.title}`;
    case "board.plan_accepted": return `accepted the plan "${p.title}" (${p.items} items)`;
    case "board.plan_rejected": return `rejected the plan "${p.title}"`;
    case "board.plan_started": return `started "${p.title}" on ${p.runner}`;
    case "board.plan_finished": return `finished "${p.title}" on ${p.runner}`;
    case "board.plan_failed": return `stopped "${p.title}" on ${p.runner}${p.note ? ` (${p.note})` : ""}`;
    case "board.item_added": return `added ${p.kind} "${p.title}"`;
    case "board.item_updated": return p.from !== p.to ? `moved "${p.title}" to ${p.to}` : `updated "${p.title}"`;
    case "board.item_removed": return `removed "${p.title}"`;
    case "agent.progress": return `is on step ${Number(p.done) + (p.current ? 1 : 0)}/${p.steps}${p.current ? `: ${p.current}` : ""} (${p.source})`;
    default: return e.type;
  }
}

const MISSION_TYPES = new Set<string>(MISSION_EVENT_TYPES);

export function applyEvent(s: MissionState, e: Envelope): MissionState {
  // The live socket subscribes to "*"; anything Mission Control doesn't model
  // (auth.*, git.ref.updated, ...) stays out of the feed.
  if (!MISSION_TYPES.has(e.type)) return s;
  const seq = Number(e.seq);
  if (seq <= s.lastSeq && s.feed.some((f) => f.seq === seq)) return s; // replayed (snapshot + live overlap)
  const p = e.payload ?? {};
  const at = e.occurred_at;
  switch (e.type) {
    case "task.created": {
      const t = task(s, p.task_id, at);
      t.title = p.title ?? t.title;
      t.dependsOn = Array.isArray(p.depends_on) ? p.depends_on : [];
      t.updatedAt = at;
      break;
    }
    case "cnp.cfp_broadcast": { const t = task(s, p.task_id, at); t.stage = advance(t, "cfp"); t.updatedAt = at; break; }
    case "cnp.proposal_submitted": { const t = task(s, p.task_id, at); t.stage = advance(t, "bidding"); t.proposals += 1; t.updatedAt = at; break; }
    case "cnp.contract_awarded": { const t = task(s, p.task_id, at); t.stage = advance(t, "awarded"); t.winner = p.node_id; t.updatedAt = at; break; }
    case "task.claimed": { const t = task(s, p.task_id, at); t.stage = advance(t, "running"); t.winner ??= p.node_id; t.updatedAt = at; break; }
    case "task.completed": { const t = task(s, p.task_id, at); t.stage = "completed"; t.updatedAt = at; break; }
    case "task.failed": { const t = task(s, p.task_id, at); t.stage = "failed"; t.updatedAt = at; break; }
    case "merge.queued": { const m = merge(s, p, at); if (m) { m.status = "queued"; m.updatedAt = at; } break; }
    case "verification.started": { const m = merge(s, p, at); if (m && m.status === "queued") { m.status = "running"; m.updatedAt = at; } break; }
    case "compliance.violation": { const m = merge(s, p, at); if (m) { m.violations += 1; m.updatedAt = at; } break; }
    case "merge.completed":
    case "merge.rejected":
    case "merge.conflict": {
      const m = merge(s, p, at);
      if (m) {
        m.status = (p.status as MergeStatus) ?? "failed";
        const conflict = p.result?.conflicts?.[0]?.entity_key;
        m.detail = e.type === "merge.conflict" && conflict ? conflict : p.result?.stage;
        m.updatedAt = at;
      }
      break;
    }
  }
  s.feed = [{ seq, type: e.type, summary: summarize(e), at, actor: e.actor_id }, ...s.feed].slice(0, FEED_LIMIT);
  s.lastSeq = Math.max(s.lastSeq, seq);
  return s;
}

/** Seeds merge items from merge_request rows (the snapshot API). */
export function applyMergeRows(s: MissionState, rows: Array<Record<string, any>>): MissionState {
  for (const r of rows) {
    s.merges[r.id] = {
      id: Number(r.id), ref: r.ref, sha: r.sha, principalId: r.principal_id, status: r.status,
      violations: Number(r.violations ?? 0),
      detail: r.result?.conflicts?.[0]?.entity_key ?? r.result?.stage,
      updatedAt: r.finished_at ?? r.started_at ?? r.created_at,
    };
  }
  return s;
}

export function applyTelemetry(s: MissionState, t: Record<string, any>, now = Date.now()): MissionState {
  s.nodes[t.node_id] = {
    id: t.node_id,
    os: t.os,
    arch: t.arch,
    cpu: clampPct(t.cpu?.utilization_percent),
    memory: clampPct(t.memory?.utilization_percent),
    gpu: clampPct(t.accelerator?.gpu_utilization_percent),
    thermal: t.thermals?.thermal_level ?? "nominal",
    agents: t.active_agents ?? [],
    lastSeen: now,
  };
  return s;
}

/** Machines reported by the CLI (GET /api/dashboard/machines). */
export function applyMachines(s: MissionState, rows: Array<Record<string, any>>, now = Date.now()): MissionState {
  for (const r of rows) {
    const id = String(r.host);
    const prev = s.nodes[id];
    s.nodes[id] = {
      id,
      os: r.os,
      arch: r.arch,
      cpu: clampPct(r.cpu),
      memory: clampPct(r.memory),
      gpu: prev?.gpu ?? 0,
      thermal: prev?.thermal ?? "nominal",
      agents: r.agents ?? [],
      lastSeen: now - Number(r.age_ms ?? 0),
      owner: r.owner,
      doing: r.busy ?? (r.mode === "watch" ? `sharing progress${r.repo ? ` in ${r.repo}` : ""}` : `on call${r.repo ? ` for ${r.repo}` : ""}`),
    };
  }
  return s;
}

const clampPct = (n: unknown) => Math.max(0, Math.min(100, Number(n) || 0));

export type Platform = "mac" | "windows" | "linux" | "other";
export function platformOf(os: string): Platform {
  if (os === "darwin") return "mac";
  if (os === "win32") return "windows";
  if (os === "linux") return "linux";
  return "other";
}

export function liveNodes(s: MissionState, now = Date.now()): NodeView[] {
  return Object.values(s.nodes)
    .filter((n) => now - n.lastSeen < NODE_STALE_MS)
    .sort((a, b) => platformOf(a.os).localeCompare(platformOf(b.os)) || a.id.localeCompare(b.id));
}

/**
 * Lays the task DAG out in columns by dependency depth (longest path from a
 * root). Unknown dependencies are ignored, and cycles are broken, so a bad
 * event can't hang the UI.
 */
export function layoutDag(tasks: Task[]): { columns: Task[][]; edges: Array<[string, string]> } {
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const depth = new Map<string, number>();
  const visiting = new Set<string>();
  const depthOf = (id: string): number => {
    if (depth.has(id)) return depth.get(id)!;
    if (visiting.has(id)) return 0; // cycle
    visiting.add(id);
    const deps = (byId.get(id)?.dependsOn ?? []).filter((d) => byId.has(d));
    const d = deps.length ? Math.max(...deps.map(depthOf)) + 1 : 0;
    visiting.delete(id);
    depth.set(id, d);
    return d;
  };
  const columns: Task[][] = [];
  for (const t of [...tasks].sort((a, b) => a.id.localeCompare(b.id))) (columns[depthOf(t.id)] ??= []).push(t);
  const edges: Array<[string, string]> = tasks.flatMap((t) => t.dependsOn.filter((d) => byId.has(d)).map((d) => [d, t.id] as [string, string]));
  return { columns: columns.filter(Boolean), edges };
}

const AUCTION_TYPES: Record<string, string> = {
  "auction.cfp": "cnp.cfp_broadcast",
  CNP_CFP: "cnp.cfp_broadcast",
  "auction.bid": "cnp.proposal_submitted",
  CNP_PROPOSAL: "cnp.proposal_submitted",
  "auction.award": "cnp.contract_awarded",
  CNP_AWARD: "cnp.contract_awarded",
  "auction.rejection": "cnp.contract_rejected",
  CNP_REJECTION: "cnp.contract_rejected",
  "task.claimed": "task.claimed",
};
let syntheticSeq = 0;

/**
 * Live CNP frames from the arbiter (events-gw broadcasts them directly, not
 * through the event store). Maps them onto the same auction stages, once per
 * frame, as negative synthetic seqs so they never collide with stored events.
 */
export function applyAuctionFrame(s: MissionState, frame: Record<string, any>): MissionState {
  const type = AUCTION_TYPES[frame?.type];
  if (!type || !frame.task_id) return s;
  const key = `${frame.type}:${frame.cfp_id ?? ""}:${frame.task_id}:${frame.node_id ?? ""}`;
  if (s.seenFrames.includes(key)) return s;
  s.seenFrames = [key, ...s.seenFrames].slice(0, 500);
  return applyEvent(s, {
    seq: --syntheticSeq,
    stream: `task:${frame.task_id}`,
    type,
    actor_id: frame.node_id ?? "arbiter",
    payload: frame,
    occurred_at: new Date(Number(frame.timestamp) || Date.now()).toISOString(),
  });
}

/** True for frames the arbiter broadcasts directly (raw, or wrapped with global_seq 0). */
export function isAuctionFrame(frame: Record<string, any>): boolean {
  return typeof frame?.type === "string" && frame.type in AUCTION_TYPES && !("seq" in frame);
}
