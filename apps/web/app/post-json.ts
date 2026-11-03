// Same-origin JSON POST for the auth pages; surfaces the server's error message.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function postJson(path: string, body: unknown): Promise<any> {
  const res = await fetch(path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.message ?? `request failed (${res.status})`);
  return data;
}
