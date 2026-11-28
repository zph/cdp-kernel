// @ts-nocheck: written against the Deno API; runs under the oracle Deno and the Bun shim. DENOC-008 DENOC-018

export default async () => {
  const names = ["rid", "write", "writeSync", "writable", "isTerminal"];
  return { type: typeof Deno.stderr, members: names.map((n) => [n, typeof Deno.stderr[n]]) };
};
