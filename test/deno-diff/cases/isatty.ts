// @ts-nocheck: written against the Deno API; runs under the oracle Deno and the Bun shim. DENOC-008 DENOC-018
import { attempt, decode, encode } from "../util.ts";

export default async ({ dir }) => {
  
  return { badRid: await attempt(() => Deno.isatty(99)), stdoutPiped: await attempt(() => Deno.isatty(1)) };
};
