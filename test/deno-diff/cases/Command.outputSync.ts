// @ts-nocheck: written against the Deno API; runs under the oracle Deno and the Bun shim. DENOC-008 DENOC-018
import { attempt, decode, encode } from "../util.ts";
export const title = "DENOC-008 Command outputSync";

export default async ({ dir }) => {
  
  const shape = (o) => ({ keys: Object.keys(o), success: o.success, code: o.code, signal: o.signal });
  const o = new Deno.Command("sh", { args: ["-c", "echo a; echo b >&2; exit 2"] }).outputSync();
  return {
    ...shape(o), out: decode(o.stdout), err: decode(o.stderr),
    pipedStdin: await attempt(() => new Deno.Command("true", { stdin: "piped" }).outputSync()),
    nullStdout: await attempt(() => new Deno.Command("echo", { stdout: "null" }).outputSync().stdout),
  };
};
