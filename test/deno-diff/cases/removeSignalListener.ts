// @ts-nocheck: written against the Deno API; runs under the oracle Deno and the Bun shim. DENOC-008 DENOC-018
import { attempt, decode, encode } from "../util.ts";

export default async ({ dir }) => {
  
  let calls = 0;
  const handler = () => { calls++; };
  Deno.addSignalListener("SIGUSR2", handler);
  Deno.removeSignalListener("SIGUSR2", handler);
  const other = () => {};
  Deno.addSignalListener("SIGUSR1", () => {});
  return { calls, ret: Deno.removeSignalListener("SIGUSR2", other) };
};
