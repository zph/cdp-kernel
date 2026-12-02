// @ts-nocheck: written against the Deno API; runs under the oracle Deno and the Bun shim. DENOC-008 DENOC-018
import { attempt } from "../util.ts";

export default async () => {
  const key = "DENOC_ENV_GET";
  Deno.env.delete(key);
  const missing = Deno.env.get(key);
  Deno.env.set(key, "v");
  return { missing: missing ?? null, present: Deno.env.get(key), empty: (Deno.env.set(key, ""), Deno.env.get(key)), badName: await attempt(() => Deno.env.get("")) };
};
