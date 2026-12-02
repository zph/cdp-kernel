import { writeFileSync } from "node:fs";
import { m } from "./macro.ts" with { "type": "macro" };

// A scan that evaluates this module writes the sentinel file.
writeFileSync(new URL("./sentinel-ran.txt", import.meta.url), "ran");
export const value = m();

// A checker that loads .env would take this branch.
if (process.env.CDPK_SENTINEL_ENV === "loaded") writeFileSync(new URL("./env-ran.txt", import.meta.url), "ran");
