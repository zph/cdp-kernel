// @ts-nocheck: written against the Deno API; runs under the oracle Deno and the Bun shim. DENOC-008 DENOC-018
import { attempt, decode, encode } from "../util.ts";

export default async ({ dir }) => {
  
  const f = (...a) => Deno.permissions.requestSync(...a);
  const names = ["read", "write", "net", "env", "sys", "run", "ffi"];
  const out = {};
  for (const name of names) {
    const s = await f({ name });
    out[name] = { state: s.state, partial: s.partial, isStatus: s instanceof Deno.PermissionStatus };
  }
  return { out, bad: await attempt(() => f({ name: "zzz" })), withPath: (await f({ name: "read", path: "/tmp" })).state, badImport: await attempt(() => f({ name: "import" })) };
};
