// @ts-nocheck: written against the Deno API; runs under the oracle Deno and the Bun shim. DENOC-008 DENOC-018
import { attempt } from "../util.ts";

export default async () => {
  const key = "DENOC_ENV_HAS";
  Deno.env.delete(key);
  const before = Deno.env.has(key);
  Deno.env.set(key, "");
  return { before, afterEmpty: Deno.env.has(key), badName: await attempt(() => Deno.env.has("")) };
};
