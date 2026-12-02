// @ts-nocheck: written against the Deno API; runs under the oracle Deno and the Bun shim. DENOC-008 DENOC-018
import { attempt } from "../util.ts";

export default async () => {
  const key = "DENOC_ENV_SHAPE";
  Deno.env.delete(key);
  const members = ["get", "set", "has", "delete", "toObject"].map((m) => typeof Deno.env[m]);
  return { members, absentBefore: Deno.env.has(key) };
};
