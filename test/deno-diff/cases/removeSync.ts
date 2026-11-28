// @ts-nocheck: written against the Deno API; runs under the oracle Deno and the Bun shim. DENOC-008 DENOC-018
import { attempt, decode, encode } from "../util.ts";

export default async ({ dir }) => {
  const f = (...a) => Deno.removeSync(...a);
  
  await Deno.writeTextFile(`${dir}/f`, "x");
  await f(`${dir}/f`);
  await Deno.mkdir(`${dir}/empty`);
  await f(`${dir}/empty`);
  await Deno.mkdir(`${dir}/full`);
  await Deno.writeTextFile(`${dir}/full/x`, "x");
  const nonEmpty = await attempt(() => f(`${dir}/full`));
  const nonEmptyExplicit = await attempt(() => f(`${dir}/full`, { recursive: false }));
  await f(`${dir}/full`, { recursive: true });
  const missing = await attempt(() => f(`${dir}/zz`));
  await Deno.mkdir(`${dir}/target`);
  await Deno.writeTextFile(`${dir}/target/keep`, "k");
  await Deno.symlink(`${dir}/target`, `${dir}/ln`);
  await f(`${dir}/ln`);
  return { nonEmpty, nonEmptyExplicit, missing, targetKept: await Deno.readTextFile(`${dir}/target/keep`) };
};
