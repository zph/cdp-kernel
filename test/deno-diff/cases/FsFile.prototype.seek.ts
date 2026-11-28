// @ts-nocheck: written against the Deno API; runs under the oracle Deno and the Bun shim. DENOC-008 DENOC-018
import { attempt, decode, encode } from "../util.ts";

export default async ({ dir }) => {
  
  await Deno.writeTextFile(`${dir}/a`, "hello world");
  const open = (o = { read: true, write: true }) => Deno.open(`${dir}/a`, o);
  
  const f = await open({ read: true });
  const buf = new Uint8Array(5);
  const toStart = await f.seek(6, Deno.SeekMode.Start);
  await f.read(buf);
  const afterRead = await f.seek(0, Deno.SeekMode.Current);
  const rel = await f.seek(-3, Deno.SeekMode.Current);
  const end = await f.seek(-5, Deno.SeekMode.End);
  const b2 = new Uint8Array(5);
  await f.read(b2);
  const pastEnd = await f.seek(100, Deno.SeekMode.Start);
  f.close();
  return { toStart, read: decode(buf), afterRead, rel, end, tail: decode(b2), pastEnd, modes: [Deno.SeekMode.Start, Deno.SeekMode.Current, Deno.SeekMode.End] };
};
