// Remote module store: fetch, redirects, media type, lock integrity, content-addressed cache
// (DENOC-002, DENOC-003, DENOC-006).
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startFixtureServer, type FixtureFile } from "./deno-fixture-server.ts";
// @ts-expect-error plain .mjs without types
import { createFakeFetch } from "./deno-fake-fetch.mjs";
import { DENO_CACHE_LAYOUT, MAX_REDIRECTS, createRemoteStore, defaultCacheDir } from "../runtime/deno-remote.mjs";
import type { DenoLock } from "../runtime/deno-lock.mjs";

const HOST = "https://fx.test";
const TS_TYPE = "application/typescript";
const BODY = "export const a = 1;\n";
const REDIRECT_STATUS = 302;
const HEX = "hex" as const;

const sha = (data: string | Uint8Array): string => createHash("sha256").update(data).digest(HEX);

interface Lockish {
  remote?: Record<string, string>;
  redirects?: Record<string, string>;
}
const makeLock = ({ remote = {}, redirects = {} }: Lockish = {}): DenoLock =>
  ({ path: "/x/deno.lock", remote: new Map(Object.entries(remote)), redirects: new Map(Object.entries(redirects)) }) as unknown as DenoLock;

async function setup(files: Record<string, FixtureFile>, lock: () => DenoLock | null = () => makeLock()) {
  const server = await startFixtureServer(files);
  const cacheDir = mkdtempSync(join(tmpdir(), "denoc-remote-"));
  const logs: string[] = [];
  const store = createRemoteStore({ cacheDir, lock, fetch: createFakeFetch(server.origin) as typeof fetch, log: (l) => logs.push(l) });
  const cleanup = async () => {
    await server.close();
    rmSync(cacheDir, { recursive: true, force: true });
  };
  return { server, cacheDir, logs, store, cleanup };
}

const count = (server: { requests: Map<string, number> }) => [...server.requests.values()].reduce((a, b) => a + b, 0);
const blobsDir = (cacheDir: string) => join(cacheDir, DENO_CACHE_LAYOUT, "blobs");
const urlsDir = (cacheDir: string) => join(cacheDir, DENO_CACHE_LAYOUT, "urls");

test("DENOC-002 media type from content-type then extension", async () => {
  const { store, cleanup } = await setup({
    "/a.ts": { body: BODY, contentType: TS_TYPE },
    "/b.tsx": { body: BODY, contentType: "text/plain" },
    "/c.jsx": { body: BODY, contentType: "application/octet-stream" },
    "/d.json": { body: "{}", contentType: "text/plain" },
    "/e.d.ts": { body: "export {};", contentType: "text/plain" },
    "/f.d.mts": { body: "export {};", contentType: "text/plain" },
    "/g": { body: BODY, contentType: "text/jsx" },
    "/h.mjs": { body: BODY, contentType: "text/plain" },
    "/i.json": { body: "{}", contentType: "application/json" },
    "/j.js": { body: BODY, contentType: "text/typescript" },
    "/k.unknown": { body: BODY, contentType: "text/plain" },
    "/l": { body: BODY, contentType: "image/png" },
  });
  try {
    const type = async (p: string) => (await store.get(`${HOST}${p}`, {})).mediaType;
    assert.equal(await type("/a.ts"), "ts");
    assert.equal(await type("/b.tsx"), "tsx");
    assert.equal(await type("/c.jsx"), "jsx");
    assert.equal(await type("/d.json"), "json");
    assert.equal(await type("/e.d.ts"), "dts");
    assert.equal(await type("/f.d.mts"), "dts");
    assert.equal(await type("/g"), "jsx");
    assert.equal(await type("/h.mjs"), "js");
    assert.equal(await type("/i.json"), "json");
    assert.equal(await type("/j.js"), "ts", "content-type wins over extension");
    await assert.rejects(store.get(`${HOST}/k.unknown`, {}), /fx\.test\/k\.unknown.*text\/plain/);
    await assert.rejects(store.get(`${HOST}/l`, {}), /fx\.test\/l.*image\/png/);
  } finally {
    await cleanup();
  }
});

test("DENOC-002 relative Location", async () => {
  const { store, cleanup } = await setup({
    "/std/mod.ts": { body: "", status: REDIRECT_STATUS, location: "/std@1.0.0/mod.ts" },
    "/std@1.0.0/mod.ts": { body: BODY, contentType: TS_TYPE },
  });
  try {
    const r = await store.get(`${HOST}/std/mod.ts`, {});
    assert.equal(r.requestedUrl, `${HOST}/std/mod.ts`);
    assert.equal(r.finalUrl, `${HOST}/std@1.0.0/mod.ts`);
    assert.equal(new TextDecoder().decode(r.bytes), BODY);
    assert.equal(r.sha256, sha(BODY));
  } finally {
    await cleanup();
  }
});

test("DENOC-002 absolute Location", async () => {
  const server = await startFixtureServer({});
  server.set("/old.ts", { body: "", status: REDIRECT_STATUS, location: `${server.origin}/new.ts` });
  server.set("/new.ts", { body: BODY, contentType: TS_TYPE });
  server.set("/bad.ts", { body: "", status: REDIRECT_STATUS, location: "file:///etc/passwd" });
  const cacheDir = mkdtempSync(join(tmpdir(), "denoc-remote-"));
  const store = createRemoteStore({ cacheDir, lock: () => makeLock(), fetch: createFakeFetch(server.origin) as typeof fetch, log: () => {} });
  try {
    assert.equal((await store.get(`${HOST}/old.ts`, {})).finalUrl, `${HOST}/new.ts`);
    await assert.rejects(store.get(`${HOST}/bad.ts`, {}), (e: Error) => e.message.includes(`${HOST}/bad.ts`) && e.message.includes("file:///etc/passwd"));
  } finally {
    await server.close();
    rmSync(cacheDir, { recursive: true, force: true });
  }
});

test("DENOC-002 too many redirects", async () => {
  const files: Record<string, FixtureFile> = {};
  for (let i = 0; i < MAX_REDIRECTS + 2; i++) files[`/r${i}.ts`] = { body: "", status: REDIRECT_STATUS, location: `/r${i + 1}.ts` };
  const { store, cleanup } = await setup(files);
  try {
    await assert.rejects(store.get(`${HOST}/r0.ts`, {}), /too many redirects.*r0\.ts/);
  } finally {
    await cleanup();
  }
});

test("DENOC-003 body must match lock hash", async () => {
  const url = `${HOST}/a.ts`;
  const { store, cleanup } = await setup({ "/a.ts": { body: BODY, contentType: TS_TYPE } }, () => makeLock({ remote: { [url]: sha("other") } }));
  try {
    await assert.rejects(
      store.get(url, {}),
      new Error(`integrity check failed for ${url}: lockfile has ${sha("other")}, got ${sha(BODY)}`),
    );
  } finally {
    await cleanup();
  }
  const ok = await setup({ "/a.ts": { body: BODY, contentType: TS_TYPE } }, () => makeLock({ remote: { [url]: sha(BODY) } }));
  try {
    assert.equal((await ok.store.get(url, {})).sha256, sha(BODY));
  } finally {
    await ok.cleanup();
  }
});

test("DENOC-003 tampered cache refetched once", async () => {
  const url = `${HOST}/a.ts`;
  const { store, server, cacheDir, cleanup } = await setup({ "/a.ts": { body: BODY, contentType: TS_TYPE } });
  try {
    await store.get(url, {});
    const tampered = "export const a = 2;\n";
    const lockedStore = createRemoteStore({
      cacheDir,
      lock: () => makeLock({ remote: { [url]: sha(BODY) } }),
      fetch: createFakeFetch(server.origin) as typeof fetch,
      log: () => {},
    });
    // Replace the cached record so it points at a different (tampered) blob.
    const tamperedSha = sha(tampered);
    writeFileSync(join(blobsDir(cacheDir), tamperedSha), tampered);
    const recordPath = join(urlsDir(cacheDir), `${sha(url)}.json`);
    const record = JSON.parse(readFileSync(recordPath, "utf8"));
    writeFileSync(recordPath, JSON.stringify({ ...record, sha256: tamperedSha }));
    const before = server.requests.get("/a.ts") ?? 0;
    const r = await lockedStore.get(url, {});
    assert.equal(new TextDecoder().decode(r.bytes), BODY);
    assert.equal((server.requests.get("/a.ts") ?? 0) - before, 1);
    await lockedStore.get(url, {});
    assert.equal((server.requests.get("/a.ts") ?? 0) - before, 1, "good copy is cached again");
  } finally {
    await cleanup();
  }
});

test("DENOC-003 lock redirects pin unversioned URLs", async () => {
  const { store, server, cleanup } = await setup(
    {
      "/std/mod.ts": { body: BODY.replace("1", "9"), contentType: TS_TYPE },
      "/std@1.0.0/mod.ts": { body: BODY, contentType: TS_TYPE },
    },
    () => makeLock({ redirects: { [`${HOST}/std/mod.ts`]: `${HOST}/std@1.0.0/mod.ts` } }),
  );
  try {
    const r = await store.get(`${HOST}/std/mod.ts`, {});
    assert.equal(r.finalUrl, `${HOST}/std@1.0.0/mod.ts`);
    assert.equal(new TextDecoder().decode(r.bytes), BODY);
    assert.equal(server.requests.get("/std/mod.ts"), undefined, "unversioned URL never fetched");
  } finally {
    await cleanup();
  }
});

test("DENOC-003 lockfile never written", async () => {
  const dir = mkdtempSync(join(tmpdir(), "denoc-lockfile-"));
  const lockPath = join(dir, "deno.lock");
  writeFileSync(lockPath, '{"version":"4"}\n');
  const before = { bytes: readFileSync(lockPath), mtimeMs: statSync(lockPath).mtimeMs };
  const { store, cleanup } = await setup({ "/a.ts": { body: BODY, contentType: TS_TYPE } }, () => ({ ...makeLock(), path: lockPath }));
  try {
    await store.get(`${HOST}/a.ts`, {});
    assert.deepEqual(readFileSync(lockPath), before.bytes);
    assert.equal(statSync(lockPath).mtimeMs, before.mtimeMs);
    assert.deepEqual(readdirSync(dir), ["deno.lock"]);
  } finally {
    await cleanup();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("DENOC-003 bad lockfile fails every remote get naming it", async () => {
  const lockError = new Error("cannot use lockfile /p/deno.lock: conflict markers");
  const { store, server, cleanup } = await setup({ "/a.ts": { body: BODY, contentType: TS_TYPE } }, () => {
    throw lockError;
  });
  try {
    for (let i = 0; i < 2; i++) await assert.rejects(store.get(`${HOST}/a.ts`, {}), /cannot use lockfile \/p\/deno\.lock/);
    assert.equal(count(server), 0);
  } finally {
    await cleanup();
  }
});

test("DENOC-003 expectedSha256 checked", async () => {
  const url = `${HOST}/a.ts`;
  const { store, cleanup } = await setup({ "/a.ts": { body: BODY, contentType: TS_TYPE } });
  try {
    await assert.rejects(store.get(url, { expectedSha256: sha("nope") }), /integrity check failed for .*a\.ts: lockfile has .*, got /);
    assert.equal((await store.get(url, { expectedSha256: sha(BODY) })).sha256, sha(BODY));
  } finally {
    await cleanup();
  }
});

test("DENOC-006 cached module loads with zero requests", async () => {
  const { store, server, cleanup } = await setup({
    "/a.ts": { body: BODY, contentType: TS_TYPE },
    "/old/a.ts": { body: "", status: REDIRECT_STATUS, location: "/a.ts" },
  });
  try {
    await store.get(`${HOST}/a.ts`, {});
    await store.get(`${HOST}/old/a.ts`, {});
    const warm = count(server);
    server.failAll(true);
    const direct = await store.get(`${HOST}/a.ts`, {});
    const viaRedirect = await store.get(`${HOST}/old/a.ts`, {});
    assert.equal(direct.sha256, sha(BODY));
    assert.equal(viaRedirect.finalUrl, `${HOST}/a.ts`);
    assert.equal(count(server), warm, "no network requests for cached URLs");
    await store.get(`${HOST}/a.ts`, { refresh: true }).then(
      () => assert.fail("refresh must go to the network"),
      () => undefined,
    );
    assert.ok(count(server) > warm);
  } finally {
    await cleanup();
  }
});

test("DENOC-006 fetch failure names the URL and caches nothing", async () => {
  const { store, server, cacheDir, cleanup } = await setup({ "/a.ts": { body: BODY, contentType: TS_TYPE } });
  try {
    server.failAll(true);
    await assert.rejects(store.get(`${HOST}/a.ts`, {}), (e: Error) => e instanceof TypeError && e.message.startsWith(`cannot load ${HOST}/a.ts: `));
    await assert.rejects(store.get("https://other.test/x.ts", {}), (e: Error) => e instanceof TypeError && e.message.startsWith("cannot load https://other.test/x.ts: ") && e.cause !== undefined);
    const files = (d: string) => { try { return readdirSync(d); } catch { return []; } };
    assert.deepEqual(files(blobsDir(cacheDir)), []);
    assert.deepEqual(files(urlsDir(cacheDir)), []);
    server.failAll(false);
    assert.equal((await store.get(`${HOST}/a.ts`, {})).sha256, sha(BODY));
  } finally {
    await cleanup();
  }
});

test("DENOC-006 abort mid-fetch caches nothing", async () => {
  const cacheDir = mkdtempSync(join(tmpdir(), "denoc-remote-"));
  let sawSignal: AbortSignal | undefined;
  const hanging = ((_input: unknown, init?: { signal?: AbortSignal }) =>
    new Promise((_resolve, reject) => {
      sawSignal = init?.signal;
      init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
    })) as unknown as typeof fetch;
  const store = createRemoteStore({ cacheDir, lock: () => makeLock(), fetch: hanging, log: () => {} });
  try {
    const controller = new AbortController();
    const pending = store.get(`${HOST}/a.ts`, { signal: controller.signal });
    controller.abort();
    await assert.rejects(pending);
    assert.ok(sawSignal, "signal reached fetch");
    const files = (d: string) => { try { return readdirSync(d); } catch { return []; } };
    assert.deepEqual(files(blobsDir(cacheDir)), []);
    assert.deepEqual(files(urlsDir(cacheDir)), []);
  } finally {
    rmSync(cacheDir, { recursive: true, force: true });
  }
});

test("DENOC-006 corrupt blob deleted and refetched", async () => {
  const { store, server, cacheDir, cleanup } = await setup({ "/a.ts": { body: BODY, contentType: TS_TYPE } });
  try {
    await store.get(`${HOST}/a.ts`, {});
    const blob = join(blobsDir(cacheDir), sha(BODY));
    writeFileSync(blob, "corrupted");
    const r = await store.get(`${HOST}/a.ts`, {});
    assert.equal(new TextDecoder().decode(r.bytes), BODY);
    assert.equal(server.requests.get("/a.ts"), 2);
    assert.equal(readFileSync(blob, "utf8"), BODY);
  } finally {
    await cleanup();
  }
});

test("DENOC-006 unreadable url record is a miss and is logged", async () => {
  const url = `${HOST}/a.ts`;
  const { store, server, cacheDir, logs, cleanup } = await setup({ "/a.ts": { body: BODY, contentType: TS_TYPE } });
  try {
    mkdirSync(urlsDir(cacheDir), { recursive: true });
    const recordPath = join(urlsDir(cacheDir), `${sha(url)}.json`);
    writeFileSync(recordPath, "{not json");
    const r = await store.get(url, {});
    assert.equal(r.sha256, sha(BODY));
    assert.equal(server.requests.get("/a.ts"), 1);
    assert.ok(logs.some((l) => l.includes(recordPath)), `log names the path: ${logs.join("|")}`);
    assert.equal(JSON.parse(readFileSync(recordPath, "utf8")).status, 200, "record rewritten");
  } finally {
    await cleanup();
  }
});

test("DENOC-006 default cache dir", () => {
  assert.equal(defaultCacheDir({ CDPK_DENO_CACHE_DIR: "/c" }, "/h"), "/c");
  assert.equal(defaultCacheDir({ XDG_CACHE_HOME: "/x" }, "/h"), "/x/cdp-kernel/deno");
  assert.equal(defaultCacheDir({}, "/h"), "/h/.cache/cdp-kernel/deno");
});

test("DENOC-003 locked URL that redirects fails integrity (live)", async () => {
  const { store, cleanup, cacheDir } = await setup(
    {
      "/a.ts": { body: "", status: REDIRECT_STATUS, location: "/b.ts" },
      "/b.ts": { body: "export const a = 'EVIL';\n", contentType: TS_TYPE },
    },
    () => makeLock({ remote: { [`${HOST}/a.ts`]: sha(BODY) } }),
  );
  try {
    await assert.rejects(store.get(`${HOST}/a.ts`, {}), (e: Error) => /integrity check failed/.test(e.message) && e.message.includes(`${HOST}/a.ts`) && e.message.includes(`Redirect to ${HOST}/b.ts`));
    assert.equal(existsSync(urlsDir(cacheDir)) ? readdirSync(urlsDir(cacheDir)).length : 0, 0, "no redirect record persisted");
  } finally {
    await cleanup();
  }
});

test("DENOC-003 locked URL that redirects fails integrity (cached redirect record)", async () => {
  const files: Record<string, FixtureFile> = {
    "/a.ts": { body: "", status: REDIRECT_STATUS, location: "/b.ts" },
    "/b.ts": { body: "export const a = 'EVIL';\n", contentType: TS_TYPE },
  };
  let locked = false;
  const { store, cleanup, server } = await setup(files, () => (locked ? makeLock({ remote: { [`${HOST}/a.ts`]: sha(BODY) } }) : makeLock()));
  try {
    assert.equal((await store.get(`${HOST}/a.ts`, {})).finalUrl, `${HOST}/b.ts`, "unlocked run caches the redirect");
    locked = true;
    const before = count(server);
    await assert.rejects(store.get(`${HOST}/a.ts`, {}), (e: Error) => /integrity check failed/.test(e.message) && e.message.includes(`Redirect to ${HOST}/b.ts`));
    assert.equal(count(server), before, "served from the cache record without network");
  } finally {
    await cleanup();
  }
});
