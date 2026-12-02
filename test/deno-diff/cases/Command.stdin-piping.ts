// @ts-nocheck: written against the Deno API; runs under the oracle Deno and the Bun shim. DENOC-008 DENOC-018
import { attempt, decode, encode } from "../util.ts";
export const title = "DENOC-008 Command stdin piping";

export default async ({ dir }) => {
  
  const p = new Deno.Command("cat", { stdin: "piped", stdout: "piped" }).spawn();
  const w = p.stdin.getWriter();
  await w.write(encode("abc"));
  await w.write(encode("def"));
  await w.close();
  const o = await p.output();
  const inherit = await new Deno.Command("cat", { stdin: "inherit", stdout: "piped" }).output();
  return { out: decode(o.stdout), code: o.code, inheritOut: decode(inherit.stdout), stdinIsWritable: p.stdin instanceof WritableStream };
};
