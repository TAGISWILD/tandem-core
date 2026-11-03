"use client";

import { useState } from "react";
import { Button, Input } from "@tandem/cinnabar-ui";
import { ErrorNote, useAction } from "../ui";

export function CreateRepo({ workspace, onCreated }: { workspace: string; onCreated?: (name: string) => void }) {
  const [name, setName] = useState("");
  const { run, pending, error } = useAction<{ name: string }>();
  const valid = /^[a-z0-9][a-z0-9-]{0,62}$/.test(name);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    const out = await run("repo.create", { name });
    if (!out) return;
    if (onCreated) onCreated(out.name);
    else window.location.assign(`/repos/${out.name}`);
  }

  return (
    <form className="form" onSubmit={submit}>
      <div className="inline-form">
        <Input
          label="Name"
          mono
          prefix={<span className="mono muted-inline">{workspace}/</span>}
          value={name}
          onChange={(e) => setName(e.target.value.toLowerCase().replace(/[^a-z0-9-]/g, "-"))}
          placeholder="my-app"
          maxLength={63}
          hint="Lowercase letters, digits and dashes."
          required
        />
        <Button type="submit" loading={pending} disabled={!valid}>
          Create repository
        </Button>
      </div>
      <ErrorNote error={error} />
    </form>
  );
}
