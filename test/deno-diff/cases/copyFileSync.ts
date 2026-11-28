// @ts-nocheck: written against the Deno API; runs under the oracle Deno and the Bun shim. DENOC-008 DENOC-018
import { attempt, decode, encode } from "../util.ts";

export default async ({ dir }) => {
  const f = (...a) => Deno.copyFileSync(...a);
  
  await Deno.writeTextFile(`${dir}/a`, "src");
  await Deno.writeTextFile(`${dir}/b`, "old");
  await f(`${dir}/a`, `${dir}/b`);
  await f(`${dir}/a`, `${dir}/c`);
  return {
    b: await Deno.readTextFile(`${dir}/b`),
    c: await Deno.readTextFile(`${dir}/c`),
    missing: await attempt(() => f(`${dir}/zz`, `${dir}/q`)),
    intoMissingDir: await attempt(() => f(`${dir}/a`, `${dir}/zz/q`)),
  };
};
