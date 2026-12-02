// @ts-nocheck: written against the Deno API; runs under the oracle Deno and the Bun shim. DENOC-008 DENOC-018
import { attempt } from "../util.ts";

export default async () => {
  const key = "DENOC_ENV_OBJ";
  Deno.env.set(key, "1");
  const obj = Deno.env.toObject();
  obj[key] = "mutated";
  return { has: obj !== undefined && typeof obj === "object", isCopy: Deno.env.get(key), pathMatches: obj.PATH === Deno.env.get("PATH") };
};
