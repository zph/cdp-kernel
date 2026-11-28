// @ts-nocheck: written against the Deno API; runs under the oracle Deno and the Bun shim. DENOC-008 DENOC-018
import { attempt, decode, encode } from "../util.ts";

export default async ({ dir }) => {
  
  const { spawn } = await import("node:child_process");
  const child = spawn("sleep", ["30"], { stdio: "ignore" });
  // node:child_process reports a signal death as (null, signal) or (143, null) depending on the runtime.
const exited = new Promise((resolve) => child.on("exit", (code, signal) => resolve({ terminated: signal === "SIGTERM" || code === 143 })));
  Deno.kill(child.pid, "SIGTERM");
  return {
    exited: await exited,
    gone: await attempt(() => Deno.kill(2147483646, "SIGTERM")),
    badSignal: await attempt(() => Deno.kill(process.pid, "SIGNOTREAL")),
  };
};
