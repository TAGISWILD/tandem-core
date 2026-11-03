import path from "node:path";
import type { NextConfig } from "next";

const config: NextConfig = {
  output: "standalone",
  // Trace from the monorepo root so workspace packages land in the standalone bundle.
  outputFileTracingRoot: path.resolve(process.cwd(), "../.."),
  poweredByHeader: false,
  // Workspace packages ship TypeScript source ("direct source exports").
  transpilePackages: ["@tandem/cinnabar-ui", "@tandem/cinnabar-tokens"],
};

export default config;
