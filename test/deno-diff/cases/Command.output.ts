// @ts-nocheck: written against the Deno API; runs under the oracle Deno and the Bun shim. DENOC-008 DENOC-018
import { attempt, decode, encode } from "../util.ts";
export const title = "DENOC-008 Command output";

export default async ({ dir }) => {
  
  const shape = (o) => ({ keys: Object.keys(o), success: o.success, code: o.code, signal: o.signal });
  const text = async (cmd) => { const o = await cmd.output(); return { ...shape(o), out: decode(o.stdout), err: decode(o.stderr) }; };
  return {
    piped: await text(new Deno.Command("sh", { args: ["-c", "echo a; echo b >&2"] })),
    exit5: shape(await new Deno.Command("sh", { args: ["-c", "exit 5"] }).output()),
    nullStdout: await attempt(async () => { const o = await new Deno.Command("echo", { args: ["x"], stdout: "null" }).output(); return o.stdout; }),
    args: decode((await new Deno.Command("echo", { args: ["a b", "c"] }).output()).stdout),
  };
};
