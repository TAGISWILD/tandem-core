// Regenerates registry.json from the component sources.
import { writeFileSync } from "node:fs";
import { renderRegistry } from "../src/build.ts";

writeFileSync(new URL("../registry.json", import.meta.url), renderRegistry());
console.log("wrote registry.json");
