// @ts-nocheck: written against the Deno API; runs under the oracle Deno and the Bun shim. DENOC-008 DENOC-018
import { attempt, decode, encode } from "../util.ts";

export default async ({ dir }) => {
  
  const m = new Map([[1, 2]]);
  return {
    obj: Deno.inspect({ a: [1, { b: 2 }], n: null, u: undefined }),
    nested: Deno.inspect({ a: { b: { c: { d: 1 } } } }),
    map: Deno.inspect(m),
    set: Deno.inspect(new Set([1, 2])),
    num: Deno.inspect(-0),
    depth0: Deno.inspect({ a: { b: 1 } }, { depth: 0 }),
    compact: Deno.inspect({ a: 1, b: 2 }, { compact: false }),
    arr: Deno.inspect([1, 2, 3]),
  };
};
