// @ts-nocheck: written against the Deno API; runs under the oracle Deno and the Bun shim. DENOC-008 DENOC-018
import { attempt, decode, encode } from "../util.ts";

export default async ({ dir }) => {
  
  await Deno.writeTextFile(`${dir}/a`, "hello world");
  const open = (o = { read: true, write: true }) => Deno.open(`${dir}/a`, o);
  
  const f = await open();
  f.truncateSync(5);
  const five = await Deno.readTextFile(`${dir}/a`);
  f.truncateSync();
  f.close();
  return { five, zero: await Deno.readTextFile(`${dir}/a`) };
};
