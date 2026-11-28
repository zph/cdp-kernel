// @ts-nocheck: written against the Deno API; runs under the oracle Deno and the Bun shim. DENOC-008 DENOC-018
import { attempt, decode, encode } from "../util.ts";
export const title = "DENOC-008 Command spawn";

export default async ({ dir }) => {
  
  const shape = (o) => ({ keys: Object.keys(o), success: o.success, code: o.code, signal: o.signal });
  const p = new Deno.Command("sh", { args: ["-c", "echo spawned; exit 4"], stdout: "piped" }).spawn();
  const o = await p.output();
  const status = await p.status;
  return { out: decode(o.stdout), status: shape(status), pidType: typeof p.pid, isChild: p instanceof Deno.ChildProcess };
};
