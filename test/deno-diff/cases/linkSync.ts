// @ts-nocheck: written against the Deno API; runs under the oracle Deno and the Bun shim. DENOC-008 DENOC-018
import { attempt, decode, encode } from "../util.ts";

export default async ({ dir }) => {
  const f = (...a) => Deno.linkSync(...a);
  
  await Deno.writeTextFile(`${dir}/a`, "x");
  await f(`${dir}/a`, `${dir}/b`);
  return {
    nlink: (await Deno.stat(`${dir}/a`)).nlink,
    content: await Deno.readTextFile(`${dir}/b`),
    missing: await attempt(() => f(`${dir}/zz`, `${dir}/c`)),
    exists: await attempt(() => f(`${dir}/a`, `${dir}/b`)),
  };
};
