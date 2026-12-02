// @ts-nocheck: written against the Deno API; runs under the oracle Deno and the Bun shim. DENOC-008 DENOC-018
import { errorClassCase } from "./_errors.ts";

export default async (ctx) => (errorClassCase("NetworkUnreachable", ctx));
