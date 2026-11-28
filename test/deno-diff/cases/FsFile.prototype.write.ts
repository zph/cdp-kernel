// @ts-nocheck: written against the Deno API; runs under the oracle Deno and the Bun shim. DENOC-008 DENOC-018
import { attempt, decode, encode } from "../util.ts";

export default async ({ dir }) => {
  
  await Deno.writeTextFile(`${dir}/a`, "hello world");
  const open = (o = { read: true, write: true }) => Deno.open(`${dir}/a`, o);
  
  const f = await open({ write: true });
  const n = await f.write(encode("HELLO"));
  f.close();
  const closed = await attempt(() => f.write(encode("x")));
  return { n, content: await Deno.readTextFile(`${dir}/a`), closed };
};
