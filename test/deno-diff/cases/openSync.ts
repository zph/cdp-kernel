// @ts-nocheck: written against the Deno API; runs under the oracle Deno and the Bun shim. DENOC-008 DENOC-018
import { attempt, decode, encode } from "../util.ts";

export default async ({ dir }) => {
  
  const f = (...a) => Deno.openSync(...a);
  await Deno.writeTextFile(`${dir}/a`, "hello");
  
  const r = await f(`${dir}/a`, { read: true });
  const buf = new Uint8Array(10);
  const n = r.readSync(buf);
  r.close();
  const w = await f(`${dir}/b`, { write: true, create: true });
  w.writeSync(encode("written"));
  w.close();
  const ap = await f(`${dir}/a`, { append: true });
  ap.writeSync(encode("+more"));
  ap.close();
  const tr = await f(`${dir}/a`, { write: true, truncate: true });
  tr.close();
  const cn = await f(`${dir}/c`, { write: true, createNew: true });
  cn.close();
  return {
    n, text: decode(buf.subarray(0, n)),
    isFsFile: r instanceof Deno.FsFile,
    className: r.constructor.name,
    b: await Deno.readTextFile(`${dir}/b`),
    truncated: await Deno.readTextFile(`${dir}/a`),
    createNewTwice: await attempt(() => f(`${dir}/c`, { write: true, createNew: true })),
    missing: await attempt(() => f(`${dir}/zz`)),
    missingExplicitRead: await attempt(() => f(`${dir}/zz`, { read: true })),
    noOptions: await attempt(() => f(`${dir}/a`, {})),
    writeAfterReadOnly: await attempt(async () => { const x = await f(`${dir}/a`, { read: true }); try { x.writeSync(encode("z")); } finally { x.close(); } }),
    mode: await (async () => { const x = await f(`${dir}/m`, { write: true, create: true, mode: 0o600 }); x.close(); return (await Deno.stat(`${dir}/m`)).mode & 0o777; })(),
  };
};
