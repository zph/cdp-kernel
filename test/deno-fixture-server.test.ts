// The local registry the Deno-compat tests fetch from, and the fetch that maps https://fx.test onto it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { jsrFixture, startFixtureServer } from "./deno-fixture-server.ts";
// @ts-expect-error plain .mjs without types
import { createFakeFetch } from "./deno-fake-fetch.mjs";

const HOST = "fx.test";
const HTTPS_FX = `https://${HOST}`;
const STATUS_FOUND = 302;
const STATUS_UNAVAILABLE = 503;
const STATUS_NOT_FOUND = 404;

test("DENOC-002 a .ts file is served as text/plain and a hit is counted", async () => {
  const fx = await startFixtureServer({ "/mod.ts": { body: "export const a = 1;\n", contentType: "text/plain" } });
  try {
    const res = await fetch(`${fx.origin}/mod.ts`);
    assert.equal(res.status, 200);
    assert.match(res.headers.get("content-type") ?? "", /^text\/plain/);
    assert.equal(await res.text(), "export const a = 1;\n");
    assert.equal(fx.requests.get("/mod.ts"), 1);
    await fetch(`${fx.origin}/mod.ts`);
    assert.equal(fx.requests.get("/mod.ts"), 2);
  } finally {
    await fx.close();
  }
});

test("DENOC-002 JSON, TSX, extensionless, trailing-slash and binary bodies are served as given", async () => {
  const bytes = new Uint8Array([0, 1, 2, 255]);
  const fx = await startFixtureServer({
    "/d.json": { body: '{"k":1}', contentType: "application/json" },
    "/c.tsx": { body: "export default <div/>;", contentType: "text/tsx" },
    "/bare": { body: "export {};" },
    "/dir/": { body: "export const dir = 1;" },
    "/b.bin": { body: bytes, contentType: "application/octet-stream" },
  });
  try {
    assert.equal(await (await fetch(`${fx.origin}/d.json`)).text(), '{"k":1}');
    assert.match((await fetch(`${fx.origin}/c.tsx`)).headers.get("content-type") ?? "", /tsx/);
    assert.equal(await (await fetch(`${fx.origin}/bare`)).text(), "export {};");
    assert.equal(await (await fetch(`${fx.origin}/dir/`)).text(), "export const dir = 1;");
    assert.deepEqual(new Uint8Array(await (await fetch(`${fx.origin}/b.bin`)).arrayBuffer()), bytes);
    assert.equal((await fetch(`${fx.origin}/missing.ts`)).status, STATUS_NOT_FOUND);
    assert.equal(fx.requests.get("/missing.ts"), 1);
  } finally {
    await fx.close();
  }
});

test("DENOC-002 relative and absolute 302 locations are served and not followed by a manual fetch", async () => {
  const fx = await startFixtureServer({
    "/rel": { body: "", status: STATUS_FOUND, location: "/target.ts" },
    "/abs": { body: "", status: STATUS_FOUND, location: "https://other.test/x.ts" },
    "/target.ts": { body: "export {};" },
  });
  try {
    const rel = await fetch(`${fx.origin}/rel`, { redirect: "manual" });
    assert.equal(rel.status, STATUS_FOUND);
    assert.equal(rel.headers.get("location"), "/target.ts");
    const abs = await fetch(`${fx.origin}/abs`, { redirect: "manual" });
    assert.equal(abs.headers.get("location"), "https://other.test/x.ts");
    const followed = await fetch(`${fx.origin}/rel`);
    assert.equal(await followed.text(), "export {};");
  } finally {
    await fx.close();
  }
});

test("DENOC-006 failAll makes every request fail, still counted, until switched off", async () => {
  const fx = await startFixtureServer({ "/m.ts": { body: "export {};" } });
  try {
    fx.failAll(true);
    assert.equal((await fetch(`${fx.origin}/m.ts`)).status, STATUS_UNAVAILABLE);
    assert.equal(fx.requests.get("/m.ts"), 1);
    fx.failAll(false);
    assert.equal((await fetch(`${fx.origin}/m.ts`)).status, 200);
    assert.equal(fx.requests.get("/m.ts"), 2);
  } finally {
    await fx.close();
  }
});

test("DENOC-002 set replaces a file while the server runs", async () => {
  const fx = await startFixtureServer({ "/m.ts": { body: "one" } });
  try {
    fx.set("/m.ts", { body: "two" });
    fx.set("/new.ts", { body: "new" });
    assert.equal(await (await fetch(`${fx.origin}/m.ts`)).text(), "two");
    assert.equal(await (await fetch(`${fx.origin}/new.ts`)).text(), "new");
  } finally {
    await fx.close();
  }
});

test("DENOC-002 the fake fetch maps https://fx.test onto the fixture origin, passing init", async () => {
  const fx = await startFixtureServer({ "/m.ts": { body: "export {};" }, "/r": { body: "", status: STATUS_FOUND, location: "/m.ts" } });
  try {
    const fakeFetch = createFakeFetch(fx.origin, HOST);
    assert.equal(await (await fakeFetch(`${HTTPS_FX}/m.ts`)).text(), "export {};");
    assert.equal(await (await fakeFetch(new URL(`${HTTPS_FX}/m.ts`))).text(), "export {};");
    const manual = await fakeFetch(`${HTTPS_FX}/r`, { redirect: "manual" });
    assert.equal(manual.status, STATUS_FOUND);
    assert.equal(fx.requests.get("/m.ts"), 2);
    const aborted = new AbortController();
    aborted.abort();
    await assert.rejects(fakeFetch(`${HTTPS_FX}/m.ts`, { signal: aborted.signal }));
  } finally {
    await fx.close();
  }
});

test("DENOC-002 the fake fetch rewrites a Location that points at the fixture origin back to https://fx.test", async () => {
  const fx = await startFixtureServer({});
  try {
    fx.set("/abs", { body: "", status: STATUS_FOUND, location: `${fx.origin}/final.ts` });
    fx.set("/elsewhere", { body: "", status: STATUS_FOUND, location: "https://other.test/z.ts" });
    const fakeFetch = createFakeFetch(fx.origin, HOST);
    const rewritten = await fakeFetch(`${HTTPS_FX}/abs`, { redirect: "manual" });
    assert.equal(rewritten.status, STATUS_FOUND);
    assert.equal(rewritten.headers.get("location"), `${HTTPS_FX}/final.ts`);
    const untouched = await fakeFetch(`${HTTPS_FX}/elsewhere`, { redirect: "manual" });
    assert.equal(untouched.headers.get("location"), "https://other.test/z.ts");
  } finally {
    await fx.close();
  }
});

test("DENOC-006 the fake fetch rejects any other https host with a TypeError naming the URL", async () => {
  const fakeFetch = createFakeFetch("http://127.0.0.1:1", HOST);
  await assert.rejects(fakeFetch("https://deno.land/x/dax/mod.ts"), (err: Error) => err instanceof TypeError && err.message.includes("https://deno.land/x/dax/mod.ts"));
});

test("DENOC-004 jsrFixture serves meta.json and per-version meta with sha256 checksums, and reports each meta's integrity", async () => {
  const sources = { "/mod.ts": "export const v = 1;\n", "/util.ts": "export const u = 2;\n" };
  const jsr = jsrFixture({
    scope: "std",
    name: "demo",
    versions: {
      "1.0.0": { files: sources, exports: { ".": "./mod.ts" } },
      "1.1.0": { files: sources, exports: { ".": "./mod.ts" }, yanked: true },
    },
  });
  const fx = await startFixtureServer(jsr.files);
  try {
    const meta = await (await fetch(`${fx.origin}/@std/demo/meta.json`)).json();
    assert.deepEqual(Object.keys(meta.versions).sort(), ["1.0.0", "1.1.0"]);
    assert.equal(meta.versions["1.1.0"].yanked, true);
    const versionMetaRes = await fetch(`${fx.origin}/@std/demo/1.0.0_meta.json`);
    const versionMetaBody = await versionMetaRes.text();
    const versionMeta = JSON.parse(versionMetaBody);
    assert.equal(versionMeta.manifest["/mod.ts"].checksum, `sha256-${createHash("sha256").update(sources["/mod.ts"]).digest("hex")}`);
    assert.deepEqual(versionMeta.exports, { ".": "./mod.ts" });
    assert.equal(jsr.integrity["1.0.0"], createHash("sha256").update(versionMetaBody).digest("hex"));
    assert.equal(await (await fetch(`${fx.origin}/@std/demo/1.0.0/mod.ts`)).text(), sources["/mod.ts"]);
  } finally {
    await fx.close();
  }
});
