import type { Metadata } from "next";
import { Login } from "./login";

export const metadata: Metadata = { title: "Sign in to Tandem" };

type SearchParams = Promise<Record<string, string | string[] | undefined>>;

/** Only same-site paths: `/control`, never `//evil.example` or a full URL. */
function safeNext(raw: unknown): string {
  return typeof raw === "string" && raw.startsWith("/") && !raw.startsWith("//") ? raw : "/control";
}

export default async function LoginPage({ searchParams }: { searchParams: SearchParams }) {
  const next = safeNext((await searchParams).next);
  return (
    <main className="shell shell-narrow">
      <h1 className="title">
        Tandem<span className="title-dot">.</span>
      </h1>
      <Login next={next} />
    </main>
  );
}
