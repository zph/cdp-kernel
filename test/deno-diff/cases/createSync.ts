// @ts-nocheck: written against the Deno API; runs under the oracle Deno and the Bun shim. DENOC-008 DENOC-018
import { attempt, decode, encode } from "../util.ts";

export default async ({ dir }) => {
  
  const f = (...a) => Deno.createSync(...a);
  await Deno.writeTextFile(`${dir}/a`, "hello");
  
  const file = await f(`${dir}/a`);
  const truncated = (await Deno.stat(`${dir}/a`)).size;
  file.writeSync(encode("new"));
  file.close();
  const made = await f(`${dir}/fresh`);
  made.close();
  return {
    truncated,
    isFsFile: file instanceof Deno.FsFile,
    className: file.constructor.name,
    content: await Deno.readTextFile(`${dir}/a`),
    fresh: (await Deno.stat(`${dir}/fresh`)).mode & 0o777 & 0o600,
    badDir: await attempt(() => f(`${dir}/zz/q`)),
  };
};
