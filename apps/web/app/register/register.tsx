"use client";

import { useState, type FormEvent } from "react";
import { startRegistration } from "@simplewebauthn/browser";
import { postJson } from "../post-json";

type Status = { kind: "idle" } | { kind: "working" } | { kind: "done"; workspace: string } | { kind: "error"; message: string };

export function Register({ initialInvite }: { initialInvite: string }) {
  const [invite, setInvite] = useState(initialInvite);
  const [name, setName] = useState("");
  const [status, setStatus] = useState<Status>({ kind: "idle" });

  async function submit(e: FormEvent) {
    e.preventDefault();
    setStatus({ kind: "working" });
    try {
      const body = { invite_code: invite.trim(), display_name: name.trim() };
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
      <section className="card" role="status">
        <h2 className="card-title">Passkey created</h2>
        <p className="muted">
          You are signed in to <span className="mono">{status.workspace}</span>. To use the CLI, run{" "}
          <span className="mono">tandem login</span>.
        </p>
      </section>
    );
  }

  return (
    <form className="card form" onSubmit={submit} aria-labelledby="register-title">
      <h2 id="register-title" className="card-title">
        Create your passkey
      </h2>
      <p className="muted">Tandem uses passkeys only: Touch ID, Windows Hello, or a security key. There is no password.</p>
      <label className="field">
        <span>Invite code</span>
        <input className="input mono" value={invite} onChange={(e) => setInvite(e.target.value)} required autoComplete="off" />
      </label>
      <label className="field">
        <span>Your name</span>
        <input className="input" value={name} onChange={(e) => setName(e.target.value)} required maxLength={80} autoComplete="name" />
      </label>
      {status.kind === "error" ? (
        <p className="notice notice-failed" role="alert">
          {status.message}
        </p>
      ) : null}
      <button className="button button-primary" type="submit" disabled={status.kind === "working"}>
        {status.kind === "working" ? "Waiting for passkey…" : "Create passkey"}
      </button>
    </form>
  );
}
