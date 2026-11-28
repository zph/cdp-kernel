// @ts-nocheck: written against the Deno API; runs under the oracle Deno and the Bun shim. DENOC-008 DENOC-018
import { attempt, decode, encode } from "../util.ts";

export default async ({ dir }) => {
  const f = (...a) => Deno.writeTextFileSync(...a);
  
  const p = `${dir}/w`;
  await f(p, "one");
  await f(p, "two", { append: true });
  const appended = await Deno.readTextFile(p);
  const createNew = await attempt(() => f(p, "x", { createNew: true }));
  const createFalse = await attempt(() => f(`${dir}/nope`, "x", { create: false }));
  await f(`${dir}/m`, "x", { mode: 0o600 });
  const mode = (await Deno.stat(`${dir}/m`)).mode & 0o777;
  const onDir = await attempt(() => f(dir, "x"));
  await f(new URL(`file://${dir}/u`), "url");
  const missingParent = await attempt(() => f(`${dir}/a/b`, "x"));
  return { appended, createNew, createFalse, mode, onDir, url: await Deno.readTextFile(`${dir}/u`), missingParent };
};
