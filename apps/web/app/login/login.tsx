"use client";

import { useState } from "react";
import { startAuthentication } from "@simplewebauthn/browser";
import { Button } from "@tandem/cinnabar-ui";
import { postJson } from "../post-json";

/** The passkey option on /login, for people who added one to their account. */
export function PasskeySignIn({ next, primary }: { next: string; primary: boolean }) {
  const [state, setState] = useState<{ kind: "idle" | "working" } | { kind: "error"; message: string }>({ kind: "idle" });

  async function signIn() {
    setState({ kind: "working" });
    try {
      const options = await postJson("/api/auth/webauthn/login/options", {});
      const response = await startAuthentication({ optionsJSON: options });
      await postJson("/api/auth/webauthn/login/verify", { response });
      window.location.assign(next);
    } catch (err) {
      const message =
        err instanceof Error && err.name === "NotAllowedError"
          ? "The passkey prompt was cancelled or timed out."
          : err instanceof Error
            ? err.message
            : "Sign-in failed.";
      setState({ kind: "error", message });
    }
  }

  return (
    <>
      {state.kind === "error" ? (
        <p className="notice notice-failed" role="alert">
          {state.message}
        </p>
      ) : null}
      <Button onClick={signIn} loading={state.kind === "working"} variant={primary ? "primary" : "secondary"} className="auth-wide">
        {state.kind === "working" ? "Waiting for passkey…" : "Sign in with passkey"}
      </Button>
    </>
  );
}
