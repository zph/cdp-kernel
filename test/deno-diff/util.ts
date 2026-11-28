// Helpers shared by differential cases; runs under Deno (oracle) and Bun (shim).
// DENOC-008 DENOC-018
export interface ErrorShape {
  class: string | null;
  name: string | null;
  code: string | null;
}

export function describeError(e: unknown): ErrorShape {
  const err = e as { constructor?: { name?: string }; name?: string; code?: string } | null;
  return { class: err?.constructor?.name ?? null, name: err?.name ?? null, code: err?.code ?? null };
}

/** Runs `fn` and returns `{ok}` or `{error}`, so a case can record several outcomes. */
export async function attempt<T>(fn: () => T | Promise<T>): Promise<{ ok: Awaited<T> } | { error: ErrorShape }> {
  try {
    return { ok: await fn() };
  } catch (e) {
    return { error: describeError(e) };
  }
}

export const decode = (bytes: Uint8Array): string => new TextDecoder().decode(bytes);
export const encode = (text: string): Uint8Array => new TextEncoder().encode(text);
