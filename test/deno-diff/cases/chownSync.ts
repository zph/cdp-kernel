// @ts-nocheck: written against the Deno API; runs under the oracle Deno and the Bun shim. DENOC-008 DENOC-018
import { attempt, decode, encode } from "../util.ts";

export default async ({ dir }) => {
  const f = (...a) => Deno.chownSync(...a);
  
  await Deno.writeTextFile(`${dir}/a`, "x");
  const before = await Deno.stat(`${dir}/a`);
  await f(`${dir}/a`, null, null);
  await f(`${dir}/a`, before.uid, before.gid);
  const after = await Deno.stat(`${dir}/a`);
  return { same: before.uid === after.uid && before.gid === after.gid, missing: await attempt(() => f(`${dir}/zz`, null, null)) };
};
