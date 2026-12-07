"use client";

import { useState } from "react";
import { Avatar, Badge, Button, Input, Select } from "@tandem/cinnabar-ui";
import type { Agent } from "@/lib/app";
import { AgentSetup } from "../setup-snippets";
import { Ago, ConfirmButton, ErrorNote, SecretOnce, useAction } from "../ui";

type Env = { mcpUrl: string; gitOrigin: string; workspace: string };

export function CreateAgent(env: Env & { onCreated?: () => void }) {
  const [name, setName] = useState("");
  const [created, setCreated] = useState<{ id: string; token: string; name: string } | null>(null);
  const { run, pending, error } = useAction<{ agent_id: string; token: string }>();

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    const out = await run("agent.create", { name });
    if (out) {
      setCreated({ id: out.agent_id, token: out.token, name });
      setName("");
      env.onCreated?.();
    }
  }

  return (
    <div className="form">
      <form className="form" onSubmit={submit}>
        <Input label="Agent name" value={name} onChange={(e) => setName(e.target.value)} placeholder="Claude" maxLength={40} required hint="Shown on its commits and in Mission Control." />
        <ErrorNote error={error} />
        <Button type="submit" loading={pending}>
          Create agent
        </Button>
      </form>
      {created ? (
        <SecretOnce title={`${created.name}'s token`} value={created.token}>
          <AgentSetup token={created.token} agentId={created.id} mcpUrl={env.mcpUrl} gitOrigin={env.gitOrigin} workspace={env.workspace} />
        </SecretOnce>
      ) : null}
    </div>
  );
}

export function AgentRow({
  agent,
  canManage,
  me,
  isAdmin,
  owners,
  ...env
}: { agent: Agent; canManage: boolean; me: string; isAdmin: boolean; owners: { id: string; name: string }[] } & Env) {
  const canHandOver = canManage && (agent.ownerId === me || agent.ownerId === null || isAdmin);
  const [fresh, setFresh] = useState<string | null>(null);
  const { run, pending, error } = useAction<{ token: string }>();

  async function newToken() {
    const out = await run("agent.token", { agent_id: agent.id, label: `issued ${new Date().toLocaleDateString()}` });
    if (out) setFresh(out.token);
  }

  return (
    <li className="list-row">
      <Avatar name={agent.name} shape="org" />
      <div className="list-row__main">
        <span className="list-row__title">{agent.name}</span>
        <div className="list-row__meta">
          <span>
            {agent.activeTokens} active {agent.activeTokens === 1 ? "token" : "tokens"}
          </span>
          <span>
            Last active <Ago at={agent.lastUsedAt} />
          </span>
          <span className="mono">{agent.id.slice(0, 8)}</span>
        </div>
        <div className="list-row__meta agent-owner">
          {canHandOver ? (
            <Select
              label="Runs on the machine of"
              options={[...(agent.ownerId ? [] : [{ value: "", label: "Anyone (no owner)" }]), ...owners.map((o) => ({ value: o.id, label: o.id === me ? `${o.name} (you)` : o.name }))]}
              value={agent.ownerId ?? ""}
              disabled={pending}
              onChange={(e) => e.target.value && void run("agent.owner", { agent_id: agent.id, owner_id: e.target.value })}
            />
          ) : (
            <span>
              Runs on {agent.ownerId === me ? "your" : agent.ownerName ? `${agent.ownerName}'s` : "any"} machine {agent.ownerId === me ? <Badge>yours</Badge> : null}
            </span>
          )}
        </div>
        {canManage && agent.tokens.length ? (
          <ul className="list">
            {agent.tokens.map((t) => (
              <li key={t.id} className="list-row">
                <div className="list-row__main">
                  <span className="small">{t.label ?? "token"}</span>
                  <div className="list-row__meta">
                    <span>
                      created <Ago at={t.createdAt} />
                      {t.createdBy ? ` by ${t.createdBy}` : ""}
                    </span>
                    <span>
                      used <Ago at={t.lastUsedAt} />
                    </span>
                  </div>
                </div>
                <ConfirmButton label="Revoke" confirm="Revoke token" pending={pending} onConfirm={() => void run("agent.token_revoke", { token_id: t.id })} />
              </li>
            ))}
          </ul>
        ) : null}
        <ErrorNote error={error} />
        {fresh ? (
          <SecretOnce title={`New token for ${agent.name}`} value={fresh}>
            <AgentSetup token={fresh} agentId={agent.id} {...env} />
          </SecretOnce>
        ) : null}
      </div>
      {canManage ? (
        <div className="list-row__actions">
          <Button variant="secondary" size="sm" loading={pending} onClick={newToken}>
            New token
          </Button>
          <ConfirmButton label="Remove" confirm="Remove agent" pending={pending} onConfirm={() => void run("agent.remove", { agent_id: agent.id })} />
        </div>
      ) : null}
    </li>
  );
}
