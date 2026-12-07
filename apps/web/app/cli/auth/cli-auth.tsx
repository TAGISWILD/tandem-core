"use client";

import { useState } from "react";
import { startAuthentication } from "@simplewebauthn/browser";
import { Badge, Button, Card } from "@tandem/cinnabar-ui";
import { SCOPE_LABELS, type CliParams } from "@/lib/cli-params";
import { GitHubForm } from "../../github-form";
import { postJson } from "../../post-json";

type Status = { kind: "idle" } | { kind: "working" } | { kind: "done" } | { kind: "error"; message: string };

export function CliAuth({ params, github }: { params: CliParams; github: boolean }) {
  const [status, setStatus] = useState<Status>({ kind: "idle" });

  async function approve() {
    setStatus({ kind: "working" });
    try {
      const options = await postJson("/api/auth/webauthn/login/options", {});
      const response = await startAuthentication({ optionsJSON: options });
      const { redirect } = await postJson("/api/auth/cli/authorize", {
        response,
        port: params.port,
        state: params.state,
        code_challenge: params.codeChallenge,
        scopes: params.scopes,
        workspace: params.workspace,
        device_label: params.deviceLabel,
      });
      setStatus({ kind: "done" });
      window.location.assign(redirect);
    } catch (err) {
      const message =
        err instanceof Error && err.name === "NotAllowedError"
          ? "The passkey prompt was cancelled or timed out."
          : err instanceof Error
            ? err.message
            : "Sign-in failed.";
      setStatus({ kind: "error", message });
    }
  }

  return (
    <Card title="Sign in to the Tandem CLI">
      <p className="muted">
        {params.deviceLabel ? (
          <>
            <span className="mono">{params.deviceLabel}</span> is asking
          </>
        ) : (
          "A terminal on this machine is asking"
        )}{" "}
        for access{params.workspace ? <> to <span className="mono">{params.workspace}</span></> : null}. It will be able to:
      </p>
      <ul className="scope-list">
        {params.scopes.map((s) => (
          <li key={s} className="scope">
            <span>{SCOPE_LABELS[s] ?? s}</span>
            <Badge mono>{s}</Badge>
          </li>
        ))}
      </ul>
      <p className="muted small">
        Only continue if you just ran <span className="mono">tandem login</span>. You will be sent back to{" "}
        <span className="mono">127.0.0.1:{params.port}</span>.
      </p>

      {status.kind === "error" ? (
        <p className="notice notice-failed" role="alert">
          {status.message}
        </p>
      ) : null}
      {status.kind === "done" ? (
        <p className="notice notice-success" role="status">
          Signed in. Returning to your terminal…
        </p>
      ) : (
        <>
          {github ? (
            <>
              <GitHubForm
                fields={{
                  intent: "cli",
                  port: params.port,
                  state: params.state,
                  code_challenge: params.codeChallenge,
                  scopes: params.scopes.join(","),
                  workspace: params.workspace,
                  device_label: params.deviceLabel,
                }}
              />
              <div className="auth-or">or</div>
            </>
          ) : null}
          <Button onClick={approve} loading={status.kind === "working"} variant={github ? "secondary" : "primary"} className="auth-wide">
            {status.kind === "working" ? "Waiting for passkey…" : "Continue with passkey"}
          </Button>
        </>
      )}
    </Card>
  );
}
