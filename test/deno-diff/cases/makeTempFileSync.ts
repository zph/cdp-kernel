// @ts-nocheck: written against the Deno API; runs under the oracle Deno and the Bun shim. DENOC-008 DENOC-018
import { attempt, decode, encode } from "../util.ts";

export default async ({ dir }) => {
  const f = (...a) => Deno.makeTempFileSync(...a);
  
  const p = await f({ dir, prefix: "pre-", suffix: "-suf" });
  const st = await Deno.stat(p);
  const plain = await f({ dir });
  const inTmp = await f();
  const realTmp = await Deno.realPath(inTmp.slice(0, inTmp.lastIndexOf("/")));
  const defaultInTmpDir = realTmp === (await Deno.realPath(Deno.env.get("TMPDIR") ?? "/tmp"));
  await Deno.remove(inTmp);
  return {
    path: p,
    isFile: st.isFile,
    mode: st.mode & 0o777,
    size: st.size,
    plainName: plain.slice(dir.length),
    defaultInTmpDir,
    badDir: await attempt(() => f({ dir: `${dir}/zz` })),
  };
};
