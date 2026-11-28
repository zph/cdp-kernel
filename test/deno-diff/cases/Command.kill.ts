// @ts-nocheck: written against the Deno API; runs under the oracle Deno and the Bun shim. DENOC-008 DENOC-018
import { attempt, decode, encode } from "../util.ts";
export const title = "DENOC-008 Command kill";

export default async ({ dir }) => {
  
  const shape = (o) => ({ keys: Object.keys(o), success: o.success, code: o.code, signal: o.signal });
  const sleeper = (options = {}) => new Deno.Command("sleep", { args: ["30"], ...options }).spawn();
  const term = sleeper();
  term.kill();
  const killed = shape(await term.status);
  const hard = sleeper();
  hard.kill("SIGKILL");
  const hardStatus = shape(await hard.status);
  const ac = new AbortController();
  const aborted = sleeper({ signal: ac.signal });
  ac.abort();
  const abortedStatus = shape(await aborted.status);
  const done = new Deno.Command("true").spawn();
  await done.status;
  return { killed, hardStatus, abortedStatus, afterExit: await attempt(() => done.kill()), badSignal: await attempt(() => sleeper().kill("SIGNOTREAL")) };
};
