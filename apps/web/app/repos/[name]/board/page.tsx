import { Card, EmptyState } from "@tandem/cinnabar-ui";
import { atLeast, boardData, mcpUrl, type BoardNode } from "@/lib/app";
import { LiveRefresh } from "../../../live";
import { Ago } from "../../../ui";
import { RepoFrame, repoContext } from "../repo-frame";
import { AddItem, LiveSessionCard, PlanCard, RerunPlan, StatusPicker, RemoveItem } from "./board-client";

export const dynamic = "force-dynamic";

type Props = { params: Promise<{ name: string }>; searchParams: Promise<Record<string, string | string[] | undefined>> };

const tasksOf = (n: BoardNode): BoardNode[] => (n.kind === "task" ? [n] : n.children.flatMap(tasksOf));

function Progress({ node }: { node: BoardNode }) {
  const t = tasksOf(node);
  const done = t.filter((x) => x.status === "done").length;
  return (
    <span className="bd-progress" title={`${done} of ${t.length} tasks done`}>
      <progress className="bd-progress__bar" value={done} max={t.length || 1} />
      <span className="bd-progress__n">
        {done}/{t.length}
      </span>
    </span>
  );
}

function Task({ node, repo, canTick, canEdit }: { node: BoardNode; repo: string; canTick: boolean; canEdit: boolean }) {
  return (
    <li className={`bd-task is-${node.status}`}>
      <StatusPicker id={node.id} status={node.status} disabled={!canTick} />
      <div className="bd-task__main">
        <span className="bd-task__title">{node.title}</span>
        {node.note || node.updatedBy ? (
          <span className="bd-task__meta">
            {node.note ? <span>“{node.note}”</span> : null}
            {node.updatedBy ? (
              <span>
                {node.updatedBy} · <Ago at={node.updatedAt} />
              </span>
            ) : null}
          </span>
        ) : null}
      </div>
      {canEdit ? <RemoveItem id={node.id} /> : null}
    </li>
  );
}

export default async function BoardPage({ params, searchParams }: Props) {
  const { name } = await params;
  const ctx = await repoContext(name, await searchParams, `/repos/${name}/board`);
  const { board, plans, live, runs } = await boardData(ctx.session, ctx.repo.id);
  const canTick = atLeast(ctx.session.role, "maintainer") || ctx.session.role === "agent";
  const canEdit = atLeast(ctx.session.role, "maintainer");
  const all = board.flatMap(tasksOf);
  const done = all.filter((t) => t.status === "done").length;

  return (
    <RepoFrame ctx={ctx} tab="board">
      <LiveRefresh ms={5000} />
      <div className="bd">
        <div className="stack-lg">
          <div className="bd-head">
            <div>
              <h2 className="section-title">Feature board</h2>
              <p className="muted small bd-head__lead">
                {all.length ? `${done} of ${all.length} tasks done.` : "No plan yet."} Agents propose plans and tick tasks over MCP; updates appear here live.
              </p>
            </div>
            {canEdit ? <AddItem repo={name} kind="phase" label="Add phase" /> : null}
          </div>

          {plans.map((p) => (
            <PlanCard key={p.id} plan={p} canDecide={canEdit} />
          ))}

          {runs.length ? (
            <ul className="bd-runs" aria-label="Accepted plans">
              {runs.map((r) => (
                <li key={r.id} className={`bd-run is-${r.status}`}>
                  <span className="bd-run__dot" aria-hidden="true" />
                  <span className="bd-run__title">{r.title}</span>
                  <span className="bd-run__meta">
                    {r.status === "waiting" ? (
                      <>
                        Accepted, waiting for an agent: run <span className="mono">tandem run</span> in a clone to start it automatically
                      </>
                    ) : r.status === "running" ? (
                      <>
                        Running on {r.runner} · started <Ago at={r.at} />
                      </>
                    ) : (
                      <>
                        {r.status === "finished" ? "Finished" : "Stopped"} on {r.runner}
                        {r.note ? ` (${r.note})` : ""} · <Ago at={r.at} />
                      </>
                    )}
                  </span>
                  {canEdit && r.status !== "running" && r.status !== "waiting" ? <RerunPlan id={r.id} /> : null}
                </li>
              ))}
            </ul>
          ) : null}

          {board.length ? (
            board.map((phase) => (
              <section key={phase.id} className="bd-phase">
                <header className="bd-phase__head">
                  <h3 className="bd-phase__title">{phase.title}</h3>
                  <Progress node={phase} />
                  {canEdit ? <RemoveItem id={phase.id} /> : null}
                </header>
                {phase.detail ? <p className="muted small bd-phase__detail">{phase.detail}</p> : null}
                {phase.children.filter((c) => c.kind === "task").length ? (
                  <ul className="bd-tasks">
                    {phase.children.filter((c) => c.kind === "task").map((t) => (
                      <Task key={t.id} node={t} repo={name} canTick={canTick} canEdit={canEdit} />
                    ))}
                  </ul>
                ) : null}
                {phase.children
                  .filter((c) => c.kind === "subphase")
                  .map((sp) => (
                    <div key={sp.id} className="bd-sub">
                      <header className="bd-sub__head">
                        <h4 className="bd-sub__title">{sp.title}</h4>
                        <Progress node={sp} />
                        {canEdit ? <RemoveItem id={sp.id} /> : null}
                      </header>
                      <ul className="bd-tasks">
                        {sp.children.map((t) => (
                          <Task key={t.id} node={t} repo={name} canTick={canTick} canEdit={canEdit} />
                        ))}
                      </ul>
                      {canTick ? <AddItem repo={name} kind="task" parentId={sp.id} label="Add task" compact /> : null}
                    </div>
                  ))}
                {canTick ? (
                  <div className="bd-phase__add">
                    <AddItem repo={name} kind="task" parentId={phase.id} label="Add task" compact />
                    {canEdit ? <AddItem repo={name} kind="subphase" parentId={phase.id} label="Add sub-phase" compact /> : null}
                  </div>
                ) : null}
              </section>
            ))
          ) : plans.length ? null : (
            <Card>
              <EmptyState
                title="The board is empty"
                body={
                  <>
                    Ask an agent to propose a plan: it calls <span className="mono">tandem_plan_propose</span> on {mcpUrl()} with phases, sub-phases and tasks.
                    Or turn an agent&apos;s live plan on the right into a proposal.
                  </>
                }
              />
            </Card>
          )}
        </div>

        <aside className="stack-lg">
          <h2 className="section-title">Agents working now</h2>
          {live.length ? (
            live.map((s) => <LiveSessionCard key={s.key} s={s} repo={name} canPropose={canEdit} />)
          ) : (
            <Card>
              <p className="muted small">
                Nothing yet. On the machine where an agent works, run <span className="mono">tandem watch</span> in this repo to stream its plan and progress here, or let the agent call{" "}
                <span className="mono">tandem_progress_share</span>.
              </p>
            </Card>
          )}
        </aside>
      </div>
    </RepoFrame>
  );
}
