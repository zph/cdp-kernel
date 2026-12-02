// @ts-nocheck: written against the Deno API; runs under the oracle Deno and the Bun shim. DENOC-008 DENOC-018
import { attempt, decode, encode } from "../util.ts";

export default async ({ dir }) => {
  
  await Deno.writeTextFile(`${dir}/a`, "hello world");
  const open = (o = { read: true, write: true }) => Deno.open(`${dir}/a`, o);
  
  const f = await open({ read: true });
  const buf = new Uint8Array(5);
  const toStart = f.seekSync(6, Deno.SeekMode.Start);
  f.readSync(buf);
  const afterRead = f.seekSync(0, Deno.SeekMode.Current);
  const end = f.seekSync(-5, Deno.SeekMode.End);
  f.close();
  return { toStart, read: decode(buf), afterRead, end };
};
