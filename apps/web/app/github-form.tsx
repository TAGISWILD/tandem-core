import { Button } from "@tandem/cinnabar-ui";

/** GitHub's mark, drawn in the current text colour. */
function GitHubMark() {
  return (
    <svg viewBox="0 0 16 16" width="1em" height="1em" fill="currentColor" aria-hidden="true">
      <path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.01 8.01 0 0 0 16 8c0-4.42-3.58-8-8-8Z" />
    </svg>
  );
}

/**
 * "Continue with GitHub" as a plain same-origin form POST to
 * /api/auth/github/start (see that route for the fields).
 */
export function GitHubForm({
  fields,
  label = "Continue with GitHub",
  variant = "primary",
}: {
  fields: Record<string, string | number | undefined | null>;
  label?: string;
  variant?: "primary" | "secondary";
}) {
  return (
    <form method="post" action="/api/auth/github/start" className="auth-form">
      {Object.entries(fields).map(([k, v]) =>
        v === undefined || v === null || v === "" ? null : <input key={k} type="hidden" name={k} value={String(v)} />,
      )}
      <Button type="submit" variant={variant} icon={<GitHubMark />} className="auth-wide">
        {label}
      </Button>
    </form>
  );
}

export const AUTH_ERRORS: Record<string, string> = {
  github_cancelled: "GitHub sign-in was cancelled.",
  github_denied: "GitHub did not accept the sign-in. Please try again.",
  github_unavailable: "GitHub could not be reached. Please try again.",
  github_not_configured: "GitHub sign-in is not set up on this server yet.",
  github_in_use: "That GitHub account is already linked to a different Tandem account.",
  state_mismatch: "That sign-in link was not started from this browser. Please try again.",
  state_expired: "That sign-in took too long. Please try again.",
  invite_invalid: "That invite is invalid, expired or already used.",
  no_workspace: "You are not a member of that workspace.",
  internal_error: "Something went wrong on our side. Please try again.",
};
