// Regenerates tokens.css from tokens.json.
import { writeFileSync } from "node:fs";
import { renderCss } from "../src/index.ts";

writeFileSync(new URL("../tokens.css", import.meta.url), renderCss());
console.log("wrote tokens.css");
