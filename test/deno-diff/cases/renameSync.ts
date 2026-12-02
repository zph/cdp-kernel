// @ts-nocheck: written against the Deno API; runs under the oracle Deno and the Bun shim. DENOC-008 DENOC-018
import { attempt, decode, encode } from "../util.ts";

export default async ({ dir }) => {
  const f = (...a) => Deno.renameSync(...a);
  
  await Deno.writeTextFile(`${dir}/a`, "x");
  await f(`${dir}/a`, `${dir}/b`);
  return {
    moved: await Deno.readTextFile(`${dir}/b`),
    oldGone: await attempt(() => Deno.stat(`${dir}/a`)),
    missing: await attempt(() => f(`${dir}/zz`, `${dir}/y`)),
  };
};
