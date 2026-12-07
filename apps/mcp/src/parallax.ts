import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";

export async function fetchPublication(
  path: string,
  auth: AuthInfo | undefined,
  params?: URLSearchParams,
) {
  const unavailable = {
    content: [{ type: "text" as const, text: "Publication read unavailable." }],
    isError: true,
  };
  if (!auth?.token || !auth.scopes.includes("parallax:read")) return unavailable;
  try {
    const origin = new URL(process.env.TANDEM_PARALLAX_WEB_ORIGIN ?? "");
    if (!["http:", "https:"].includes(origin.protocol) || origin.username || origin.password
        || origin.pathname !== "/" || origin.search || origin.hash) return unavailable;

    const url = new URL("/api/parallax/v1/" + path, origin);
    if (params) url.search = params.toString();
    const response = await fetch(url, {
      headers: { authorization: `Bearer ${auth.token}` },
      redirect: "error",
      cache: "no-store",
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) return unavailable;
    return { content: [{ type: "text" as const, text: JSON.stringify(await response.json()) }] };
  } catch {
    return unavailable;
  }
}
