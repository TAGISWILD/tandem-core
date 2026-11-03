"use client";

// Small client pieces shared by the signed-in pages.

import { useCallback, useState, type ReactNode } from "react";
import { useRouter } from "next/navigation";
import { Button } from "@tandem/cinnabar-ui";
import { postJson } from "./post-json";

/** POST /api/app/<action>, then re-render the server page with fresh data. */
export function useAction<T = Record<string, unknown>>() {
  const router = useRouter();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const run = useCallback(
    async (action: string, body: Record<string, unknown> = {}, { refresh = true } = {}): Promise<T | undefined> => {
      setPending(true);
      setError(null);
      try {
        const out = (await postJson(`/api/app/${action}`, body)) as T;
        if (refresh) router.refresh();
        return out;
      } catch (err) {
        setError(err instanceof Error ? err.message : "Something went wrong.");
        return undefined;
      } finally {
        setPending(false);
      }
    },
    [router],
  );
  return { run, pending, error, setError };
}

export function ErrorNote({ error }: { error: string | null }) {
  return error ? (
    <p className="notice notice-failed" role="alert">
      {error}
    </p>
  ) : null;
}

/** A command or secret with a copy button. */
export function CopyField({ value, label, secret = false }: { value: string; label?: string; secret?: boolean }) {
  const [copied, setCopied] = useState(false);
  async function copy() {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      setCopied(false);
    }
  }
  return (
    <div className="copy">
      {label ? <span className="install-label">{label}</span> : null}
      <div className={secret ? "copy-row copy-row--secret" : "copy-row"}>
        <pre className="install-cmd copy-value">{value}</pre>
        <Button variant="secondary" size="sm" onClick={copy} aria-label={`Copy ${label ?? "value"}`}>
          {copied ? "Copied" : "Copy"}
        </Button>
      </div>
    </div>
  );
}

/** A freshly minted secret: shown once, with what to do with it. */
export function SecretOnce({ title, value, children }: { title: string; value: string; children?: ReactNode }) {
  return (
    <div className="secret-once" role="status">
      <p className="secret-once__title">{title}</p>
      <p className="muted small secret-once__warn">Copy it now. Tandem stores only a hash, so it can't be shown again.</p>
      <CopyField value={value} secret />
      {children}
    </div>
  );
}

/** "3 minutes ago", with the exact time on hover. */
export function Ago({ at }: { at: string | null }) {
  if (!at) return <span className="muted-inline">never</span>;
  const d = new Date(at);
  const s = Math.round((Date.now() - d.getTime()) / 1000);
  const rel =
    s < 0
      ? `in ${fmt(-s)}`
      : s < 45
        ? "just now"
        : `${fmt(s)} ago`;
  return (
    <time dateTime={at} title={d.toISOString()} suppressHydrationWarning>
      {rel}
    </time>
  );
}

function fmt(s: number): string {
  if (s < 3600) return `${Math.max(1, Math.round(s / 60))} min`;
  if (s < 86400) return `${Math.round(s / 3600)} h`;
  return `${Math.round(s / 86400)} d`;
}

/** Ask once before something destructive. */
export function ConfirmButton({
  label,
  confirm,
  onConfirm,
  pending,
  variant = "ghost",
}: {
  label: string;
  confirm: string;
  onConfirm: () => void;
  pending?: boolean;
  variant?: "ghost" | "danger" | "secondary";
}) {
  const [asking, setAsking] = useState(false);
  if (!asking) {
    return (
      <Button variant={variant} size="sm" onClick={() => setAsking(true)}>
        {label}
      </Button>
    );
  }
  return (
    <span className="confirm">
      <Button variant="danger" size="sm" loading={pending} onClick={onConfirm}>
        {confirm}
      </Button>
      <Button variant="ghost" size="sm" onClick={() => setAsking(false)}>
        Cancel
      </Button>
    </span>
  );
}
