// @ts-nocheck: written against the Deno API; runs under the oracle Deno and the Bun shim. DENOC-008 DENOC-018
import { attempt, decode, encode } from "../util.ts";

export default async ({ dir }) => {
  const f = (...a) => Deno.readLinkSync(...a);
  
  await Deno.writeTextFile(`${dir}/t`, "x");
  await Deno.symlink("some/target", `${dir}/ln`);
  return {
    target: await f(`${dir}/ln`),
    notALink: await attempt(() => f(`${dir}/t`)),
    missing: await attempt(() => f(`${dir}/zz`)),
  };
};
