// @ts-nocheck: written against the Deno API; runs under the oracle Deno and the Bun shim. DENOC-008 DENOC-018
import { attempt, decode, encode } from "../util.ts";

export default async ({ dir }) => {
  
  const d = Object.getOwnPropertyDescriptor(Deno, "jupyter");
  return { present: "jupyter" in Deno, accessor: typeof d.get === "function", enumerable: d.enumerable, configurable: d.configurable };
};
