// @ts-nocheck: written against the Deno API; runs under the oracle Deno and the Bun shim. DENOC-008 DENOC-018
import { errorClassCase, errnoTable } from "./_errors.ts";

export default async (ctx) => ({ shape: await errorClassCase("NotFound", ctx), errnoTable: await errnoTable(ctx) });
