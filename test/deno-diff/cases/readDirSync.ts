// @ts-nocheck: written against the Deno API; runs under the oracle Deno and the Bun shim. DENOC-008 DENOC-018
import { attempt, decode, encode } from "../util.ts";

export default async ({ dir }) => {
  const f = (...a) => Deno.readDirSync(...a);
  
  await Deno.writeTextFile(`${dir}/f`, "x");
  await Deno.mkdir(`${dir}/d`);
  await Deno.symlink(`${dir}/f`, `${dir}/ln`);
  const collect = async (it) => { const out = []; if (it[Symbol.asyncIterator]) { for await (const e of it) out.push(e); } else { for (const e of it) out.push(e); } return out.sort((a, b) => (a.name < b.name ? -1 : 1)); };
  const entries = await collect(f(dir));
  return {
    entries,
    keys: Object.keys(entries[0]),
    missing: await attempt(async () => collect(f(`${dir}/zz`))),
    onFile: await attempt(async () => collect(f(`${dir}/f`))),
  };
};
