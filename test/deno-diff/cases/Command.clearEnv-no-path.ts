// @ts-nocheck: written against the Deno API; runs under the oracle Deno and the Bun shim. DENOC-008 DENOC-018
import { attempt, decode, encode } from "../util.ts";
export const title = "DENOC-008 Command clearEnv without PATH";

export default async ({ dir }) => {
  
  const cmd = () => new Deno.Command("sh", { clearEnv: true, args: ["-c", "echo hi"] });
  return {
    outputSync: await attempt(() => cmd().outputSync()),
    output: await attempt(() => cmd().output()),
    spawn: await attempt(() => cmd().spawn()),
    absolute: await attempt(async () => decode((await new Deno.Command("/bin/sh", { clearEnv: true, args: ["-c", "echo hi"] }).output()).stdout)),
    withSlash: await attempt(async () => decode((await new Deno.Command("/usr/bin/env", { clearEnv: true }).output()).stdout)),
  };
};
