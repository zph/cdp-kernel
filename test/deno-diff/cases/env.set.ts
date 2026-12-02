// @ts-nocheck: written against the Deno API; runs under the oracle Deno and the Bun shim. DENOC-008 DENOC-018
import { attempt } from "../util.ts";

export default async () => {
  const key = "DENOC_ENV_SET";
  Deno.env.set(key, "1");
  const first = Deno.env.get(key);
  Deno.env.set(key, "2");
  return { first, second: Deno.env.get(key), seenByProcess: process.env[key], badName: await attempt(() => Deno.env.set("", "x")), badEq: await attempt(() => Deno.env.set("A=B", "x")), badValue: await attempt(() => Deno.env.set(key, "a\0b")) };
};
