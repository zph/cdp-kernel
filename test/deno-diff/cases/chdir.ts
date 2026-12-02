// @ts-nocheck: written against the Deno API; runs under the oracle Deno and the Bun shim. DENOC-008 DENOC-018
import { attempt, decode, encode } from "../util.ts";

export default async ({ dir }) => {
  
  const before = Deno.cwd();
  await Deno.writeTextFile(`${dir}/f`, "x");
  let result;
  try {
    Deno.chdir(dir);
    const real = await Deno.realPath(dir);
    result = { moved: (await Deno.realPath(Deno.cwd())) === real, missing: await attempt(() => Deno.chdir(`${dir}/zz`)), onFile: await attempt(() => Deno.chdir(`${dir}/f`)), url: await attempt(() => Deno.chdir(new URL(`file://${dir}`))) };
  } finally {
    Deno.chdir(before);
  }
  return result;
};
