import type { Metadata } from "next";
import { Card } from "@tandem/cinnabar-ui";
import { parseCliParams } from "@/lib/cli-params";
import { githubEnabled } from "@/lib/github";
import { CliAuth } from "./cli-auth";

export const metadata: Metadata = { title: "Sign in to the Tandem CLI" };
export const dynamic = "force-dynamic";

type SearchParams = Promise<Record<string, string | string[] | undefined>>;

export default async function CliAuthPage({ searchParams }: { searchParams: SearchParams }) {
  const raw = await searchParams;
  const parsed = parseCliParams(raw);

  return (
    <main className="shell shell-narrow">
      <h1 className="title">
        Tandem<span className="title-dot">.</span>
      </h1>
      {parsed.ok ? (
        <CliAuth params={parsed.value} github={githubEnabled()} />
      ) : (
        <Card title="This sign-in link is invalid" role="alert">
          <p className="muted">{parsed.error}. Run <span className="mono">tandem login</span> again to get a fresh link.</p>
        </Card>
      )}
    </main>
  );
}
