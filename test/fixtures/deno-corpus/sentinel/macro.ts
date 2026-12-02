import { writeFileSync } from "node:fs";

// A scan that expands macros writes the sentinel file.
writeFileSync(new URL("./macro-ran.txt", import.meta.url), "ran");
export function m() {
  return 1;
}
