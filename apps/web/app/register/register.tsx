"use client";

import { useState, type FormEvent } from "react";
import { startRegistration } from "@simplewebauthn/browser";
import { Button, Card, Input } from "@tandem/cinnabar-ui";
import { postJson } from "../post-json";

type Status = { kind: "idle" } | { kind: "working" } | { kind: "done"; workspace: string } | { kind: "error"; message: string };

export function Register({ initialInvite, mode }: { initialInvite: string; mode: "invite" | "add" }) {
  const [invite, setInvite] = useState(initialInvite);
  const [name, setName] = useState("");
  const [status, setStatus] = useState<Status>({ kind: "idle" });

  async function submit(e: FormEvent) {
    e.preventDefault();
    setStatus({ kind: "working" });
    try {
      const body = mode === "add" ? {} : { invite_code: invite.trim(), display_name: name.trim() };
      const options = await postJson("/api/auth/webauthn/register/options", body);
      const response = await startRegistration({ optionsJSON: options });
      const result = await postJson("/api/auth/webauthn/register/verify", { ...body, response });
      setStatus({ kind: "done", workspace: result.workspace.slug });
    } catch (err) {
      const message =
        err instanceof Error && err.name === "NotAllowedError"
          ? "The passkey prompt was cancelled or timed out."
          : err instanceof Error
            ? err.message
            : "Registration failed.";
      setStatus({ kind: "error", message });
    }
  }

  if (status.kind === "done") {
    return (
      <Card title="Passkey created" role="status">
        <p className="muted">
          You are signed in to <span className="mono">{status.workspace}</span>. To use the CLI, run{" "}
          <span className="mono">tandem login</span>.
        </p>
        <a className="cn-button cn-button--secondary cn-button--md" href={mode === "add" ? "/settings" : "/welcome"}>
          {mode === "add" ? "Back to settings" : "Get started"}
        </a>
      </Card>
    );
  }

  return (
    <Card title={mode === "add" ? "Add a passkey" : "Create your passkey"}>
      <form className="form" onSubmit={submit}>
        <p className="muted">
          {mode === "add"
            ? "Sign in faster next time with Touch ID, Windows Hello, or a security key."
            : "Touch ID, Windows Hello, or a security key. There is no password."}
        </p>
        {mode === "invite" ? (
          <>
            <Input label="Invite code" mono value={invite} onChange={(e) => setInvite(e.target.value)} required autoComplete="off" />
            <Input label="Your name" value={name} onChange={(e) => setName(e.target.value)} required maxLength={80} autoComplete="name" />
          </>
        ) : null}
        {status.kind === "error" ? (
          <p className="notice notice-failed" role="alert">
            {status.message}
          </p>
        ) : null}
        <Button type="submit" loading={status.kind === "working"}>
          {status.kind === "working" ? "Waiting for passkey…" : mode === "add" ? "Add passkey" : "Create passkey"}
        </Button>
      </form>
    </Card>
  );
}
