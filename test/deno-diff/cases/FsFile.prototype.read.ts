// @ts-nocheck: written against the Deno API; runs under the oracle Deno and the Bun shim. DENOC-008 DENOC-018
import { attempt, decode, encode } from "../util.ts";

export default async ({ dir }) => {
  
  await Deno.writeTextFile(`${dir}/a`, "hello world");
  const open = (o = { read: true, write: true }) => Deno.open(`${dir}/a`, o);
  
  const f = await open({ read: true });
  const a = new Uint8Array(5);
  const n1 = await f.read(a);
  const b = new Uint8Array(100);
  const n2 = await f.read(b);
  const eof = await f.read(new Uint8Array(4));
  const zero = await f.read(new Uint8Array(0));
  f.close();
  const closed = await attempt(() => f.read(new Uint8Array(1)));
  return { n1, a: decode(a), n2, b: decode(b.subarray(0, n2)), eof, zero, closed };
};
