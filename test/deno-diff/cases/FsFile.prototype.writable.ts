// @ts-nocheck: written against the Deno API; runs under the oracle Deno and the Bun shim. DENOC-008 DENOC-018
import { attempt, decode, encode } from "../util.ts";

export default async ({ dir }) => {
  
  await Deno.writeTextFile(`${dir}/a`, "hello world");
  const open = (o = { read: true, write: true }) => Deno.open(`${dir}/a`, o);
  
  const f = await open({ write: true, truncate: true });
  const w = f.writable.getWriter();
  await w.write(encode("via stream"));
  await w.close();
  return { content: await Deno.readTextFile(`${dir}/a`) };
};
