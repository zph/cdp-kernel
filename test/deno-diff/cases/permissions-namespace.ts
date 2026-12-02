// @ts-nocheck: written against the Deno API; runs under the oracle Deno and the Bun shim. DENOC-008 DENOC-018
// Own file name: `permissions.ts` would collide with `Permissions.ts` on a case-insensitive filesystem.
export const member = "permissions";

export default async () => {
  const names = ["query", "querySync", "request", "requestSync", "revoke", "revokeSync"];
  return { type: typeof Deno.permissions, members: names.map((n) => [n, typeof Deno.permissions[n]]) };
};
