// A fetch for tests that stands in for the network: https://<host>/... goes to the local fixture server,
// any other https host is unreachable, as offline (DENOC-002, DENOC-006). Plain ESM: runs under Bun and Node.
const DEFAULT_HOST = "fx.test";
const REDIRECT_MIN = 300;
const REDIRECT_MAX = 399;

export function createFakeFetch(origin, host = DEFAULT_HOST) {
  const fakeOrigin = `https://${host}`;
  return async function fakeFetch(input, init) {
    const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
    if (url.protocol !== "https:" || url.host !== host) {
      throw new TypeError(`fetch failed: ${url.href} is unreachable (offline test fetch only serves ${fakeOrigin})`);
    }
    const res = await fetch(`${origin}${url.pathname}${url.search}`, init);
    const location = res.headers.get("location");
    if (res.status < REDIRECT_MIN || res.status > REDIRECT_MAX || location === null || !location.startsWith(`${origin}/`)) return res;
    const headers = new Headers(res.headers);
    headers.set("location", `${fakeOrigin}${location.slice(origin.length)}`);
    return new Response(await res.arrayBuffer(), { status: res.status, statusText: res.statusText, headers });
  };
}
