// @ts-nocheck: written against the Deno API; runs under the oracle Deno and the Bun shim. DENOC-008 DENOC-018
import { attempt, decode, encode } from "../util.ts";

export default async ({ dir }) => {
  
  await Deno.writeTextFile(`${dir}/a`, "hello world");
  const open = (o = { read: true, write: true }) => Deno.open(`${dir}/a`, o);
  
  const f = await open({ read: true });
  const a = new Uint8Array(5);
  const n1 = f.readSync(a);
  const b = new Uint8Array(100);
  const n2 = f.readSync(b);
  const eof = f.readSync(new Uint8Array(4));
  f.close();
  return { n1, a: decode(a), n2, b: decode(b.subarray(0, n2)), eof, closed: await attempt(() => f.readSync(new Uint8Array(1))) };
};
