// Shim runner: `bun --no-install --no-env-file --no-macros run-bun.mjs`, job in DENOC_JOB.
// Installs the bun-compat shim as globalThis.Deno. DENOC-018
import process from "node:process";
import { createDenoShim, SHIM_TARGET } from "../../runtime/deno-compat.mjs";
import { JOB_ENV, runJob } from "./harness.ts";

const jobFile = process.env[JOB_ENV];
if (!jobFile) throw new Error(`${JOB_ENV} is not set`);
globalThis.Deno = createDenoShim({ jupyter: {}, target: SHIM_TARGET.bunCompat });
await runJob(jobFile);
