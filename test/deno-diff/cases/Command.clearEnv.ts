// @ts-nocheck: written against the Deno API; runs under the oracle Deno and the Bun shim. DENOC-008 DENOC-018
import { attempt, decode, encode } from "../util.ts";
export const title = "DENOC-008 Command clearEnv";

export default async ({ dir }) => {
  
  const run = async (options) => decode((await new Deno.Command("/usr/bin/env", options).output()).stdout).split("\n").filter(Boolean).sort();
  return {
    withPath: await run({ clearEnv: true, env: { PATH: "/usr/bin:/bin", DENOC_X: "1" } }),
    empty: await run({ clearEnv: true }),
    merged: (await run({ env: { DENOC_X: "1" } })).includes("DENOC_X=1"),
    resolvedOnGivenPath: decode((await new Deno.Command("sh", { clearEnv: true, env: { PATH: "/usr/bin:/bin" }, args: ["-c", "echo ok"] }).output()).stdout).trim(),
  };
};
