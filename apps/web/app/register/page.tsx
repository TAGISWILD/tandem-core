import type { Metadata } from "next";
import { Card } from "@tandem/cinnabar-ui";
import { githubEnabled } from "@/lib/github";
import { getPageSession } from "@/lib/session";
import { GitHubForm } from "../github-form";
import { Register } from "./register";

export const metadata: Metadata = { title: "Join Tandem" };
export const dynamic = "force-dynamic";

type SearchParams = Promise<Record<string, string | string[] | undefined>>;

/**
 * Signed in: add a passkey to your account (a faster sign-in next time).
 * Signed out, with an invite: join with GitHub, or with a passkey only.
 */
export default async function RegisterPage({ searchParams }: { searchParams: SearchParams }) {
  const raw = (await searchParams).invite;
  const invite = typeof raw === "string" ? raw : "";
  const session = await getPageSession();
  const github = githubEnabled();

  return (
    <main className="shell shell-narrow">
      <h1 className="title">
        Tandem<span className="title-dot">.</span>
      </h1>
      {session ? (
        <Register mode="add" initialInvite="" />
      ) : (
        <>
          {github ? (
            <Card title={invite ? "You're invited" : "Create your account"}>
              <p className="muted">
                {invite
                  ? "Continue with GitHub to accept the invite. You can add a passkey afterwards."
                  : "Continue with GitHub to create your account and a personal workspace."}
              </p>
              <GitHubForm fields={{ intent: "web", next: "/control", invite }} />
            </Card>
          ) : null}
          {invite || !github ? (
            <>
              {github ? <div className="auth-or">or use a passkey only</div> : null}
              <Register mode="invite" initialInvite={invite} />
            </>
          ) : null}
        </>
      )}
    </main>
  );
}
