// @ts-nocheck: written against the Deno API; runs under the oracle Deno and the Bun shim. DENOC-008 DENOC-018
import { attempt } from "../util.ts";

export default async () => {
  const key = "DENOC_ENV_DELETE";
  Deno.env.set(key, "1");
  const returned = Deno.env.delete(key);
  return { returned: returned ?? null, gone: Deno.env.has(key), again: Deno.env.delete(key) ?? null, seenByProcess: process.env[key] ?? null, badName: await attempt(() => Deno.env.delete("")) };
};
