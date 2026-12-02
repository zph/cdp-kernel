// @ts-nocheck: written against the Deno API; runs under the oracle Deno and the Bun shim. DENOC-008 DENOC-018
import { attempt, decode, encode } from "../util.ts";

export default async ({ dir }) => {
  
  const s = await Deno.permissions.query({ name: "read" });
  return { isInstance: s instanceof Deno.PermissionStatus, ctor: await attempt(() => new Deno.PermissionStatus()), state: s.state, partial: s.partial, name: Deno.PermissionStatus.name };
};
