// @ts-nocheck: written against the Deno API; runs under the oracle Deno and the Bun shim. DENOC-008 DENOC-018
import { attempt, decode, encode } from "../util.ts";

export default async ({ dir }) => {
  const f = (...a) => Deno.utimeSync(...a);
  
  await Deno.writeTextFile(`${dir}/a`, "x");
  // atime after mtime: macOS bumps an atime older than mtime when anything (e.g. Spotlight) reads the file.
  await f(`${dir}/a`, 3, 2);
  const first = await Deno.stat(`${dir}/a`);
  await f(`${dir}/a`, new Date(7000), new Date(6000));
  const second = await Deno.stat(`${dir}/a`);
  return {
    first: [first.atime.getTime(), first.mtime.getTime()],
    second: [second.atime.getTime(), second.mtime.getTime()],
    missing: await attempt(() => f(`${dir}/zz`, 1, 2)),
  };
};
