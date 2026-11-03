import { defineConfig } from "tsup";

export default defineConfig({
  entry: {
    "bin/tandem": "src/bin/tandem.ts",
    "bin/git-credential-tandem": "src/bin/git-credential-tandem.ts",
    "index": "src/index.ts"
  },
  format: ["esm"],
  dts: true,
  clean: true,
  target: "es2022",
  banner: {
    js: `import { createRequire as __createRequire } from "node:module"; const require = __createRequire(import.meta.url);`
  },
  noExternal: ["@tandem/worktree", "@tandem/events", "proper-lockfile"]
});
