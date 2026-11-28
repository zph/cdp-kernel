import { writeFileSync } from "node:fs";

writeFileSync(new URL("./preload-ran.txt", import.meta.url), "ran");
