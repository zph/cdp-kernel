// @ts-nocheck: written against the Deno API; runs under the oracle Deno and the Bun shim. DENOC-008 DENOC-018

export default async () => {
  const names = ["rid", "read", "readSync", "readable", "isTerminal"];
  return { type: typeof Deno.stdin, members: names.map((n) => [n, typeof Deno.stdin[n]]) };
};
