// @ts-nocheck: written against the Deno API; runs under the oracle Deno and the Bun shim. DENOC-008 DENOC-018
import { attempt, decode, encode } from "../util.ts";

export default async ({ dir }) => {
  return { type: typeof Deno.pid, isProcessPid: Deno.pid === process.pid, desc: typeof Object.getOwnPropertyDescriptor(Deno, "pid").get };
};
