// Shared body of the Deno.errors.* cases: class shape, plus the errno that maps to it on 2.1. DENOC-008 DENOC-018
// @ts-nocheck: written against the Deno API.
import { attempt } from "../util.ts";

export async function errorClassCase(name, { dir }) {
  const C = Deno.errors[name];
  const e = new C("boom");
  return {
    isFunction: typeof C === "function",
    name: e.name,
    className: C.name,
    message: e.message,
    isError: e instanceof Error,
    isSelf: e instanceof C,
    toString: String(e),
    hasStack: typeof e.stack === "string",
    proto: Object.getPrototypeOf(C) === Error,
  };
}

/** Real operations whose errno Deno 2.1.10 maps to a class (or leaves a plain Error); recorded for NotFound. */
export async function errnoTable({ dir }) {
  await Deno.writeTextFile(`${dir}/f`, "x");
  await Deno.mkdir(`${dir}/d`);
  await Deno.writeTextFile(`${dir}/d/x`, "x");
  await Deno.symlink(`${dir}/loop`, `${dir}/loop`);
  return {
    ENOENT: await attempt(() => Deno.readTextFile(`${dir}/zz`)),
    EEXIST: await attempt(() => Deno.mkdir(`${dir}/d`)),
    EISDIR: await attempt(() => Deno.readTextFile(`${dir}/d`)),
    ENOTDIR: await attempt(() => Deno.readTextFile(`${dir}/f/x`)),
    ENOTEMPTY: await attempt(() => Deno.remove(`${dir}/d`)),
    ELOOP: await attempt(() => Deno.readTextFile(`${dir}/loop`)),
    EINVAL: await attempt(() => Deno.readLink(`${dir}/f`)),
    ESRCH: await attempt(() => Deno.kill(2147483646, "SIGTERM")),
  };
}
