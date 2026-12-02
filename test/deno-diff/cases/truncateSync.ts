// @ts-nocheck: written against the Deno API; runs under the oracle Deno and the Bun shim. DENOC-008 DENOC-018
import { attempt, decode, encode } from "../util.ts";

export default async ({ dir }) => {
  const f = (...a) => Deno.truncateSync(...a);
  
  await Deno.writeTextFile(`${dir}/a`, "hello");
  await f(`${dir}/a`, 2);
  const two = await Deno.readTextFile(`${dir}/a`);
  await f(`${dir}/a`);
  const zero = await Deno.readTextFile(`${dir}/a`);
  await f(`${dir}/a`, 3);
  const grown = (await Deno.readFile(`${dir}/a`));
  return { two, zero, grown, missing: await attempt(() => f(`${dir}/zz`, 1)) };
};
