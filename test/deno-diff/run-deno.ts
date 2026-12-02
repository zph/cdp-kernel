// Oracle runner: `<oracle> run -A --no-lock --no-config run-deno.ts`, job in DENOC_JOB. DENOC-018
import process from "node:process";
import { JOB_ENV, runJob } from "./harness.ts";

const jobFile = process.env[JOB_ENV];
if (!jobFile) throw new Error(`${JOB_ENV} is not set`);
await runJob(jobFile);
