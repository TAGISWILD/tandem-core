import { rpConfig } from "../rp";
import { PS1 } from "./install-ps1";
import { SH } from "./install-sh";

export const CLI_PACKAGE = "@ethiccode/tandem";
const MIN_NODE = 24; // apps/cli and the root package.json both require >= 24


/** The installer for this server: it points the CLI at the origin that served it. */
export function installScript(name: "install.ps1" | "install.sh"): Response {
  const origin = rpConfig().origin;
  const body = (name === "install.ps1" ? PS1 : SH)
    .replaceAll("__ORIGIN__", origin)
    .replaceAll("__HOST__", new URL(origin).host)
    .replaceAll("__PACKAGE__", CLI_PACKAGE)
    .replaceAll("__MIN_NODE__", String(MIN_NODE));
  return new Response(name === "install.ps1" ? body.replace(/\n/g, "\r\n") : body, {
    headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "public, max-age=300", "x-content-type-options": "nosniff" },
  });
}
