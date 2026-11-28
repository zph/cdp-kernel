// @ts-nocheck: written against the Deno API; runs under the oracle Deno and the Bun shim. DENOC-008 DENOC-018
import { attempt, decode, encode } from "../util.ts";

export default async ({ dir }) => {
  const f = (...a) => Deno.writeFileSync(...a);
  
  const p = `${dir}/w`;
  await f(p, encode("one"));
  await f(p, encode("two"), { append: true });
  const appended = await Deno.readTextFile(p);
  const createNew = await attempt(() => f(p, encode("x"), { createNew: true }));
  const createFalse = await attempt(() => f(`${dir}/nope`, encode("x"), { create: false }));
  await f(`${dir}/m`, encode("x"), { mode: 0o640 });
  const mode = (await Deno.stat(`${dir}/m`)).mode & 0o777;
  const onDir = await attempt(() => f(dir, encode("x")));
  return { appended, createNew, createFalse, mode, onDir };
};
