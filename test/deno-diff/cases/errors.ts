// @ts-nocheck: written against the Deno API; runs under the oracle Deno and the Bun shim. DENOC-008 DENOC-018

export default async () => {
  const names = Object.keys(Deno.errors);
  return { type: typeof Deno.errors, members: names.map((n) => [n, typeof Deno.errors[n]]) };
};
