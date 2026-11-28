// @ts-nocheck: written against the Deno API; runs under the oracle Deno and the Bun shim. DENOC-008 DENOC-018
import { attempt, decode, encode } from "../util.ts";

export default async ({ dir }) => {
  const f = (...a) => Deno.mkdirSync(...a);
  
  await f(`${dir}/a`);
  const exists = await attempt(() => f(`${dir}/a`));
  const parentMissing = await attempt(() => f(`${dir}/x/y`));
  await f(`${dir}/x/y/z`, { recursive: true });
  const recursiveExisting = await attempt(() => f(`${dir}/x/y`, { recursive: true }));
  await f(`${dir}/m`, { mode: 0o700 });
  const mode = (await Deno.stat(`${dir}/m`)).mode & 0o777;
  const overFile = await (async () => { await Deno.writeTextFile(`${dir}/file`, "x"); return attempt(() => f(`${dir}/file`)); })();
  const throughFile = await attempt(() => f(`${dir}/file/sub`));
  return { exists, parentMissing, recursiveExisting, mode, overFile, throughFile };
};
