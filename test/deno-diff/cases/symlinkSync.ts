// @ts-nocheck: written against the Deno API; runs under the oracle Deno and the Bun shim. DENOC-008 DENOC-018
import { attempt, decode, encode } from "../util.ts";

export default async ({ dir }) => {
  const f = (...a) => Deno.symlinkSync(...a);
  
  await Deno.writeTextFile(`${dir}/t`, "x");
  await f(`${dir}/t`, `${dir}/ln`);
  await f("relative-target", `${dir}/rel`);
  return {
    isSymlink: (await Deno.lstat(`${dir}/ln`)).isSymlink,
    target: await Deno.readLink(`${dir}/ln`),
    rel: await Deno.readLink(`${dir}/rel`),
    exists: await attempt(() => f(`${dir}/t`, `${dir}/ln`)),
  };
};
