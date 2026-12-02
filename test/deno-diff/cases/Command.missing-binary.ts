// @ts-nocheck: written against the Deno API; runs under the oracle Deno and the Bun shim. DENOC-008 DENOC-018
import { attempt, decode, encode } from "../util.ts";
export const title = "DENOC-008 Command missing binary";

export default async ({ dir }) => {
  
  const missing = () => new Deno.Command("denoc-no-such-binary-xyz");
  return {
    outputSync: await attempt(() => missing().outputSync()),
    spawn: await attempt(() => missing().spawn()),
    output: await attempt(() => missing().output()),
    badCwdSync: await attempt(() => new Deno.Command("sh", { cwd: `${dir}/zz` }).outputSync()),
    badCwd: await attempt(() => new Deno.Command("sh", { cwd: `${dir}/zz` }).output()),
    notExecutable: await attempt(() => new Deno.Command("/etc/hosts").outputSync()),
  };
};
