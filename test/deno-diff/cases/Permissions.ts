// @ts-nocheck: written against the Deno API; runs under the oracle Deno and the Bun shim. DENOC-008 DENOC-018

export default async () => {
  return {
    isFunction: typeof Deno.Permissions === "function",
    ctor: await attempt(() => new Deno.Permissions()),
    isInstance: Deno.permissions instanceof Deno.Permissions,
  };
};
async function attempt(fn) {
  try {
    return { ok: await fn() };
  } catch (e) {
    return { error: { class: e.constructor.name, name: e.name, code: e.code ?? null } };
  }
}
