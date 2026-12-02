// @ts-nocheck: written against the Deno API; runs under the oracle Deno and the Bun shim. DENOC-008 DENOC-018
import { attempt, decode, encode } from "../util.ts";

export default async ({ dir }) => {
  
  return { keys: Object.keys(Deno.version), deno: Deno.version.deno, types: [typeof Deno.version.v8, typeof Deno.version.typescript] };
};
