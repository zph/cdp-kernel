// @ts-nocheck: written against the Deno API; runs under the oracle Deno and the Bun shim. DENOC-008 DENOC-018
import { attempt, decode, encode } from "../util.ts";

export default async ({ dir }) => {
  const f = (...a) => Deno.readFileSync(...a);
  
  await Deno.writeFile(`${dir}/a`, new Uint8Array([1, 2, 255]));
  await Deno.mkdir(`${dir}/d`);
  const bytes = await f(`${dir}/a`);
  return {
    bytes,
    isU8: bytes instanceof Uint8Array,
    missing: await attempt(() => f(`${dir}/zz`)),
    isDir: await attempt(() => f(`${dir}/d`)),
  };
};
