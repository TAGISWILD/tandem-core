"use client";

import { useState } from "react";
import { Badge, Button, Input, Select } from "@tandem/cinnabar-ui";
import type { AccountData } from "@/lib/app";
import { Ago, ConfirmButton, ErrorNote, SecretOnce, useAction } from "../ui";

export function CreatePat() {
  const [label, setLabel] = useState("");
  const [days, setDays] = useState("90");
  const [token, setToken] = useState<string | null>(null);
  const { run, pending, error } = useAction<{ token: string }>();

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    const out = await run("token.create", { label, days: Number(days) });
    if (out) {
      setToken(out.token);
      setLabel("");
    }
  }

  return (
    <form className="form" onSubmit={submit}>
      <div className="inline-form">
        <Input label="What is it for?" value={label} onChange={(e) => setLabel(e.target.value)} placeholder="Laptop git" maxLength={80} required />
        <Select
          label="Expires"
          options={[
            { value: "30", label: "30 days" },
            { value: "90", label: "90 days" },
            { value: "365", label: "1 year" },
          ]}
          value={days}
          onChange={(e) => setDays(e.target.value)}
        />
        <Button type="submit" loading={pending}>
          Create token
        </Button>
      </div>
      <ErrorNote error={error} />
      {token ? <SecretOnce title="Your new access token" value={token} /> : null}
    </form>
  );
}

export function TokenRow({ token, kind }: { token: AccountData["tokens"][number]; kind: string }) {
  const { run, pending, error } = useAction();
  return (
    <li className="list-row">
      <div className="list-row__main">
        <span className="list-row__title">
          {token.label ?? kind} {token.current ? <Badge status="success">this browser</Badge> : <Badge>{kind}</Badge>}
        </span>
        <div className="list-row__meta">
          <span>
            created <Ago at={token.createdAt} />
          </span>
          <span>
            used <Ago at={token.lastUsedAt} />
          </span>
          {token.expiresAt ? (
            <span>
              expires <Ago at={token.expiresAt} />
            </span>
          ) : null}
        </div>
        <ErrorNote error={error} />
      </div>
      {token.current ? null : (
        <ConfirmButton label="Revoke" confirm="Revoke" pending={pending} onConfirm={() => void run("token.revoke", { token_id: token.id })} />
      )}
    </li>
  );
}

export function PasskeyRow({ passkey }: { passkey: AccountData["passkeys"][number] }) {
  const { run, pending, error } = useAction();
  return (
    <li className="list-row">
      <div className="list-row__main">
        <span className="list-row__title">
          {passkey.nickname ?? "Passkey"} {passkey.synced ? <Badge>synced</Badge> : null}
        </span>
        <div className="list-row__meta">
          <span>
            added <Ago at={passkey.createdAt} />
          </span>
          <span>
            used <Ago at={passkey.lastUsedAt} />
          </span>
        </div>
        <ErrorNote error={error} />
      </div>
      <ConfirmButton label="Remove" confirm="Remove passkey" pending={pending} onConfirm={() => void run("passkey.remove", { id: passkey.id })} />
    </li>
  );
}

export function RenameWorkspace({ current }: { current: string }) {
  const [name, setName] = useState(current);
  const { run, pending, error } = useAction();
  return (
    <form
      className="form"
      onSubmit={(e) => {
        e.preventDefault();
        void run("workspace.rename", { name });
      }}
    >
      <div className="inline-form">
        <Input label="Display name" value={name} onChange={(e) => setName(e.target.value)} maxLength={80} required />
        <Button type="submit" variant="secondary" loading={pending} disabled={name.trim() === current}>
          Rename
        </Button>
      </div>
      <p className="muted small">The address stays the same, so clone URLs keep working.</p>
      <ErrorNote error={error} />
    </form>
  );
}
