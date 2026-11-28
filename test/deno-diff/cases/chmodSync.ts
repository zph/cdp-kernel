// @ts-nocheck: written against the Deno API; runs under the oracle Deno and the Bun shim. DENOC-008 DENOC-018
import { attempt, decode, encode } from "../util.ts";

export default async ({ dir }) => {
  const f = (...a) => Deno.chmodSync(...a);
  
  await Deno.writeTextFile(`${dir}/a`, "x");
  await f(`${dir}/a`, 0o600);
  const first = (await Deno.stat(`${dir}/a`)).mode & 0o777;
  await f(`${dir}/a`, 0o755);
  const second = (await Deno.stat(`${dir}/a`)).mode & 0o777;
  return { first, second, missing: await attempt(() => f(`${dir}/zz`, 0o600)) };
};
