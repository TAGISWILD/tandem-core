"use client";

import { useState } from "react";
import { Avatar, Badge, Button, Select } from "@tandem/cinnabar-ui";
import type { Invite, Member } from "@/lib/app";
import { Ago, ConfirmButton, ErrorNote, SecretOnce, useAction } from "../ui";

const LABEL: Record<string, string> = { owner: "Owner", admin: "Admin", maintainer: "Maintainer", viewer: "Viewer", agent: "Agent" };

export function MemberRow({ member, isSelf, canManage, roles }: { member: Member; isSelf: boolean; canManage: boolean; roles: string[] }) {
  const { run, pending, error } = useAction<{ left?: boolean }>();
  const options = Array.from(new Set([member.role, ...roles])).map((r) => ({ value: r, label: LABEL[r] ?? r }));

  async function remove() {
    const out = await run("member.remove", { principal_id: member.id }, { refresh: !isSelf });
    if (out?.left) window.location.assign("/control");
  }

  return (
    <li className="list-row">
      <Avatar name={member.name} src={member.avatarUrl ?? undefined} />
      <div className="list-row__main">
        <span className="list-row__title">
          {member.name} {isSelf ? <Badge>you</Badge> : null}
        </span>
        <div className="list-row__meta">
          {member.githubLogin ? <span className="mono">@{member.githubLogin}</span> : null}
          <span>
            Joined <Ago at={member.joinedAt} />
          </span>
        </div>
        <ErrorNote error={error} />
      </div>
      <div className="list-row__actions">
        {canManage && !isSelf ? (
          <div className="role-select">
            <Select
              label="Role"
              options={options}
              value={member.role}
              disabled={pending}
              onChange={(e) => void run("member.role", { principal_id: member.id, role: e.target.value })}
            />
          </div>
        ) : (
          <Badge>{LABEL[member.role] ?? member.role}</Badge>
        )}
        {isSelf ? (
          <ConfirmButton label="Leave" confirm="Leave workspace" pending={pending} onConfirm={remove} />
        ) : canManage ? (
          <ConfirmButton label="Remove" confirm="Remove" pending={pending} onConfirm={remove} />
        ) : null}
      </div>
    </li>
  );
}

export function InviteForm({ roles }: { roles: string[] }) {
  const [role, setRole] = useState(roles[0]);
  const [days, setDays] = useState("7");
  const [link, setLink] = useState<string | null>(null);
  const { run, pending, error } = useAction<{ url: string }>();

  async function create(e: React.FormEvent) {
    e.preventDefault();
    const out = await run("invite.create", { role, days: Number(days) });
    if (out) setLink(out.url);
  }

  return (
    <form className="form" onSubmit={create}>
      <Select label="Role" options={roles.map((r) => ({ value: r, label: LABEL[r] ?? r }))} value={role} onChange={(e) => setRole(e.target.value)} />
      <Select
        label="Link expires after"
        options={[
          { value: "1", label: "1 day" },
          { value: "7", label: "7 days" },
          { value: "30", label: "30 days" },
        ]}
        value={days}
        onChange={(e) => setDays(e.target.value)}
      />
      <ErrorNote error={error} />
      <Button type="submit" loading={pending}>
        Create invite link
      </Button>
      {link ? <SecretOnce title={`Invite link for a new ${LABEL[role]?.toLowerCase()}`} value={link} /> : null}
    </form>
  );
}

export function InviteRow({ invite }: { invite: Invite }) {
  const { run, pending, error } = useAction();
  return (
    <li className="list-row">
      <div className="list-row__main">
        <span className="list-row__title">{LABEL[invite.role] ?? invite.role}</span>
        <div className="list-row__meta">
          {invite.createdBy ? <span>by {invite.createdBy}</span> : null}
          <span>
            expires <Ago at={invite.expiresAt} />
          </span>
        </div>
        <ErrorNote error={error} />
      </div>
      <ConfirmButton label="Revoke" confirm="Revoke" pending={pending} onConfirm={() => void run("invite.revoke", { id: invite.id })} />
    </li>
  );
}
