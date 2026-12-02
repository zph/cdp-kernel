// @ts-nocheck: written against the Deno API; runs under the oracle Deno and the Bun shim. DENOC-008 DENOC-018
import { attempt, decode, encode } from "../util.ts";

export default async ({ dir }) => {
  
  class Sub extends Deno.FsFile {}
  await Deno.writeTextFile(`${dir}/a`, "x");
  const file = await Deno.open(`${dir}/a`);
  file.close();
  return {
    name: Deno.FsFile.name,
    isFunction: typeof Deno.FsFile === "function",
    extendable: typeof Sub === "function" && Object.getPrototypeOf(Sub) === Deno.FsFile,
    instance: file instanceof Deno.FsFile,
    disposeIsFunction: typeof file[Symbol.dispose] === "function",
  };
};
