// @ts-nocheck: written against the Deno API; runs under the oracle Deno and the Bun shim. DENOC-008 DENOC-018
import { attempt, decode, encode } from "../util.ts";

export default async ({ dir }) => {
  const f = (...a) => Deno.readTextFileSync(...a);
  
  await Deno.writeTextFile(`${dir}/a`, "h\u00e9llo");
  await Deno.writeFile(`${dir}/bad`, new Uint8Array([0x66, 0xff, 0x6f]));
  await Deno.mkdir(`${dir}/d`);
  return {
    text: await f(`${dir}/a`),
    url: await f(new URL(`file://${dir}/a`)),
    badUtf8: await f(`${dir}/bad`),
    missing: await attempt(() => f(`${dir}/zz`)),
    isDir: await attempt(() => f(`${dir}/d`)),
  };
};
