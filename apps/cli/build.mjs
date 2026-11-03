// Bundles the two CLI entry points, with the workspace packages they import,
// into self-contained files for the npm package (dist/ is all that ships).
import { build } from "esbuild";

await build({
  entryPoints: ["src/bin/tandem.ts", "src/bin/git-credential-tandem.ts"],
  outdir: "dist",
  bundle: true,
  platform: "node",
  target: "node24",
  format: "esm",
  logLevel: "warning",
  // CommonJS dependencies (proper-lockfile) call require() for Node built-ins.
  banner: { js: 'import { createRequire as __tandemRequire } from "node:module"; const require = __tandemRequire(import.meta.url);' },
});
