// @ts-nocheck: written against the Deno API; runs under the oracle Deno and the Bun shim. DENOC-008 DENOC-018
import { attempt, decode, encode } from "../util.ts";

export default async ({ dir }) => {
  const f = (...a) => Deno.realPathSync(...a);
  
  await Deno.mkdir(`${dir}/d`);
  await Deno.writeTextFile(`${dir}/d/f`, "x");
  await Deno.symlink(`${dir}/d`, `${dir}/ln`);
  return {
    viaLink: await f(`${dir}/ln/f`),
    dots: await f(`${dir}/d/../d/f`),
    missing: await attempt(() => f(`${dir}/zz`)),
  };
};
