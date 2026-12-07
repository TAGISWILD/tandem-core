import type { Metadata } from "next";
import { Card } from "@tandem/cinnabar-ui";
import { githubEnabled } from "@/lib/github";
import { safeNext } from "@/lib/http";
import { AUTH_ERRORS, GitHubForm } from "../github-form";
import { PasskeySignIn } from "./login";

export const metadata: Metadata = { title: "Sign in to Tandem" };
export const dynamic = "force-dynamic";

type SearchParams = Promise<Record<string, string | string[] | undefined>>;

export default async function LoginPage({ searchParams }: { searchParams: SearchParams }) {
  const params = await searchParams;
  const next = safeNext(params.next);
  const error = typeof params.error === "string" ? (AUTH_ERRORS[params.error] ?? AUTH_ERRORS.internal_error) : undefined;
  const github = githubEnabled();

  return (
    <main className="shell shell-narrow">
      <h1 className="title">
        Tandem<span className="title-dot">.</span>
      </h1>
      <Card title="Sign in">
        <p className="muted">
          {github
            ? "New to Tandem? Continuing with GitHub creates your account and a personal workspace."
            : "Use the passkey you registered for this workspace."}
        </p>
        {error ? (
          <p className="notice notice-failed" role="alert">
            {error}
          </p>
        ) : null}
        {github ? (
          <>
            <GitHubForm fields={{ intent: "web", next }} />
            <div className="auth-or">or</div>
          </>
        ) : null}
        <PasskeySignIn next={next} primary={!github} />
      </Card>
    </main>
  );
}
