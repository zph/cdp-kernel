// @ts-nocheck: written against the Deno API; runs under the oracle Deno and the Bun shim. DENOC-008 DENOC-018
import { attempt, decode, encode } from "../util.ts";
export const isolate = true;

export default async ({ dir }) => {
  
  Deno.stdout.writeSync(encode("before exit\n"));
  Deno.exit(7);
};
