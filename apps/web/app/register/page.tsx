import type { Metadata } from "next";
import { Register } from "./register";

export const metadata: Metadata = { title: "Create your Tandem passkey" };

type SearchParams = Promise<Record<string, string | string[] | undefined>>;

export default async function RegisterPage({ searchParams }: { searchParams: SearchParams }) {
  const invite = (await searchParams).invite;
  return (
    <main className="shell shell-narrow">
      <h1 className="title">
        Tandem<span className="title-dot">.</span>
      </h1>
      <Register initialInvite={typeof invite === "string" ? invite : ""} />
    </main>
  );
}
