// @ts-nocheck: written against the Deno API; runs under the oracle Deno and the Bun shim. DENOC-008 DENOC-018
import { attempt, decode, encode } from "../util.ts";

export default async ({ dir }) => {
  
  let got;
  const done = new Promise((resolve) => { got = resolve; });
  const handler = () => got("received");
  Deno.addSignalListener("SIGUSR2", handler);
  Deno.kill(Deno.pid, "SIGUSR2");
  const r = await done;
  Deno.removeSignalListener("SIGUSR2", handler);
  return { r };
};
