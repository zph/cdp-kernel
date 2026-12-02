// Remote module store: fetch with manual redirects, media type, lockfile integrity, content-addressed cache
// (DENOC-002, DENOC-003, DENOC-006; design D5, D6, 4.1, 4.2). Runs under Node and Bun; never writes the lockfile.
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export const DENO_CACHE_SUBDIR = "deno";
export const DENO_CACHE_LAYOUT = "v1";
export const DENO_CACHE_DIR_ENV = "CDPK_DENO_CACHE_DIR";
export const MAX_REDIRECTS = 10;
/** DENOC-006: a loader fetch (headers and body) that gets no answer in this long fails naming its URL. */
export const LOADER_FETCH_TIMEOUT_MS = 60_000;

const XDG_CACHE_HOME_ENV = "XDG_CACHE_HOME";
const APP_CACHE_DIR = "cdp-kernel";
const HOME_CACHE_DIR = ".cache";
const BLOBS_DIR = "blobs";
const URLS_DIR = "urls";
const HASH_ALGORITHM = "sha256";
const HEX = "hex";
const STATUS_OK = 200;
const STATUS_REDIRECT_RECORD = 302;
const REDIRECT_MIN = 300;
const REDIRECT_MAX = 399;
const HTTP_SCHEMES = Object.freeze(["http:", "https:"]);
const TEMP_SUFFIX_BYTES = 6;
const NOT_FOUND_CODE = "ENOENT";
const MS_PER_SECOND = 1000;

export const MEDIA_TYPE = Object.freeze({ TS: "ts", TSX: "tsx", JS: "js", JSX: "jsx", JSON: "json", DTS: "dts" });

/** DENOC-002: content types that decide the media type on their own (design 4.2). */
const MEDIA_TYPE_BY_CONTENT_TYPE = new Map([
  ["application/typescript", MEDIA_TYPE.TS],
  ["text/typescript", MEDIA_TYPE.TS],
  ["video/mp2t", MEDIA_TYPE.TS],
  ["application/x-typescript", MEDIA_TYPE.TS],
  ["text/tsx", MEDIA_TYPE.TSX],
  ["application/javascript", MEDIA_TYPE.JS],
  ["text/javascript", MEDIA_TYPE.JS],
  ["application/ecmascript", MEDIA_TYPE.JS],
  ["text/jsx", MEDIA_TYPE.JSX],
  ["application/json", MEDIA_TYPE.JSON],
]);
/** Content types that defer to the URL's extension. */
const EXTENSION_DECIDES = new Set(["text/plain", "application/octet-stream", ""]);
/** Longest suffix first: `.d.ts` must win over `.ts`. */
const MEDIA_TYPE_BY_EXTENSION = Object.freeze([
  [".d.ts", MEDIA_TYPE.DTS],
  [".d.mts", MEDIA_TYPE.DTS],
  [".d.cts", MEDIA_TYPE.DTS],
  [".tsx", MEDIA_TYPE.TSX],
  [".jsx", MEDIA_TYPE.JSX],
  [".ts", MEDIA_TYPE.TS],
  [".mts", MEDIA_TYPE.TS],
  [".cts", MEDIA_TYPE.TS],
  [".js", MEDIA_TYPE.JS],
  [".mjs", MEDIA_TYPE.JS],
  [".cjs", MEDIA_TYPE.JS],
  [".json", MEDIA_TYPE.JSON],
]);

/** DENOC-006: `CDPK_DENO_CACHE_DIR`, else `$XDG_CACHE_HOME/cdp-kernel/deno`, else `~/.cache/cdp-kernel/deno`. */
export function defaultCacheDir(env, home) {
  if (env[DENO_CACHE_DIR_ENV]) return env[DENO_CACHE_DIR_ENV];
  const base = env[XDG_CACHE_HOME_ENV] || join(home, HOME_CACHE_DIR);
  return join(base, APP_CACHE_DIR, DENO_CACHE_SUBDIR);
}

const sha256Of = (data) => createHash(HASH_ALGORITHM).update(data).digest(HEX);

// DENOC-002
function detectMediaType(url, contentType) {
  const bare = (contentType ?? "").split(";")[0].trim().toLowerCase();
  const byType = MEDIA_TYPE_BY_CONTENT_TYPE.get(bare);
  if (byType) return byType;
  if (EXTENSION_DECIDES.has(bare)) {
    const pathname = new URL(url).pathname.toLowerCase();
    const hit = MEDIA_TYPE_BY_EXTENSION.find(([suffix]) => pathname.endsWith(suffix));
    if (hit) return hit[1];
  }
  throw new TypeError(`cannot load ${url}: unsupported media type ${bare === "" ? "(none)" : bare}`);
}

function writeAtomic(path, data) {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.${randomBytes(TEMP_SUFFIX_BYTES).toString(HEX)}.tmp`;
  writeFileSync(tmp, data);
  renameSync(tmp, path);
}

function isRecord(value) {
  if (value === null || typeof value !== "object") return false;
  if (value.status === STATUS_REDIRECT_RECORD) return typeof value.location === "string";
  return value.status === STATUS_OK && typeof value.sha256 === "string" && typeof value.contentType === "string";
}

/**
 * @param {{cacheDir: string, lock: () => (import("./deno-lock.mjs").DenoLock | null), fetch?: typeof fetch,
 *   log: (line: string) => void, fetchTimeoutMs?: number}} options
 */
export function createRemoteStore({ cacheDir, lock, fetch: fetchImpl = globalThis.fetch, log, fetchTimeoutMs = LOADER_FETCH_TIMEOUT_MS }) {
  const root = join(cacheDir, DENO_CACHE_LAYOUT);
  const blobPath = (hash) => join(root, BLOBS_DIR, hash);
  const urlRecordPath = (url) => join(root, URLS_DIR, `${sha256Of(url)}.json`);

  // DENOC-006: an unreadable record is logged with its path and treated as a miss.
  function readUrlRecord(url) {
    const path = urlRecordPath(url);
    let text;
    try {
      text = readFileSync(path, "utf8");
    } catch (error) {
      if (error?.code !== NOT_FOUND_CODE) log(`cannot read cache entry ${path} for ${url}: ${error.message}`);
      return null;
    }
    try {
      const record = JSON.parse(text);
      if (isRecord(record)) return record;
      log(`ignoring malformed cache entry ${path} for ${url}`);
    } catch (error) {
      log(`cannot parse cache entry ${path} for ${url}: ${error.message}`);
    }
    return null;
  }

  // DENOC-006: a blob whose hash does not match its name is deleted and refetched.
  function readBlob(hash) {
    const path = blobPath(hash);
    let bytes;
    try {
      bytes = readFileSync(path);
    } catch (error) {
      if (error?.code !== NOT_FOUND_CODE) log(`cannot read cached blob ${path}: ${error.message}`);
      return null;
    }
    if (sha256Of(bytes) === hash) return bytes;
    log(`deleting corrupt cached blob ${path}`);
    try {
      rmSync(path, { force: true });
    } catch (error) {
      log(`cannot delete corrupt cached blob ${path}: ${error.message}`);
    }
    return null;
  }

  function writeCache(path, data) {
    try {
      writeAtomic(path, data);
    } catch (error) {
      log(`cannot write cache entry ${path}: ${error.message}`);
    }
  }

  // DENOC-003
  function checkIntegrity(url, expected, actual) {
    if (expected !== undefined && expected !== actual) {
      throw new Error(`integrity check failed for ${url}: lockfile has ${expected}, got ${actual}`);
    }
  }

  // DENOC-003: a pinned URL must serve its own bytes; a redirect is not the pinned content.
  function failPinnedRedirect(url, expected, target) {
    throw new Error(`integrity check failed for ${url}: lockfile has ${expected}, got Redirect to ${target}`);
  }

  // DENOC-006: every hop carries the caller's signal and its own timeout (covering the body read too).
  function timedHop(signal) {
    const timeout = AbortSignal.timeout(fetchTimeoutMs);
    return { signal: signal ? AbortSignal.any([signal, timeout]) : timeout, timedOut: () => timeout.aborted && !signal?.aborted };
  }

  function loadError(url, timing, cause) {
    if (timing.timedOut()) return new TypeError(`cannot load ${url}: no response within ${fetchTimeoutMs / MS_PER_SECOND} s`, { cause });
    return new TypeError(`cannot load ${url}: ${cause?.message ?? cause}`, { cause });
  }

  async function fetchOnce(url, timing, signal) {
    try {
      return await fetchImpl(url, { redirect: "manual", signal: timing.signal });
    } catch (cause) {
      if (signal?.aborted) throw cause;
      throw loadError(url, timing, cause);
    }
  }

  async function get(url, { signal, expectedSha256, refresh = false } = {}) {
    const current = lock();
    const pending = [];
    let at = url;
    let hops = 0;
    const hop = (next) => {
      hops += 1;
      if (hops > MAX_REDIRECTS) throw new Error(`too many redirects loading ${url} (more than ${MAX_REDIRECTS})`);
      at = next;
    };
    const flushRedirects = () => {
      for (const r of pending) {
        writeCache(urlRecordPath(r.url), JSON.stringify({ url: r.url, status: STATUS_REDIRECT_RECORD, location: r.location }));
      }
    };
    for (;;) {
      // DENOC-003: lockfile redirects are applied before any fetch.
      const pinned = current?.redirects.get(at);
      if (pinned !== undefined && pinned !== at) {
        hop(pinned);
        continue;
      }
      const expected = expectedSha256 ?? current?.remote.get(at);
      const record = refresh ? null : readUrlRecord(at);
      if (record?.status === STATUS_REDIRECT_RECORD) {
        const cachedTarget = new URL(record.location, at).href;
        if (expected !== undefined) failPinnedRedirect(at, expected, cachedTarget); // DENOC-003
        hop(cachedTarget);
        continue;
      }
      if (record?.status === STATUS_OK && (expected === undefined || expected === record.sha256)) {
        // DENOC-006: served without any network request.
        const bytes = readBlob(record.sha256);
        if (bytes) {
          flushRedirects();
          return { requestedUrl: url, finalUrl: at, bytes, sha256: record.sha256, mediaType: detectMediaType(at, record.contentType) };
        }
      }
      const timing = timedHop(signal);
      const res = await fetchOnce(at, timing, signal);
      if (res.status >= REDIRECT_MIN && res.status <= REDIRECT_MAX && res.headers.get("location") !== null) {
        const location = res.headers.get("location");
        await res.body?.cancel();
        const target = new URL(location, at);
        if (expected !== undefined) failPinnedRedirect(at, expected, target.href); // DENOC-003
        // DENOC-002: never follow a redirect to a non-http(s) scheme.
        if (!HTTP_SCHEMES.includes(target.protocol)) {
          throw new Error(`cannot load ${url}: ${at} redirects to ${target.href}, which is not an http(s) URL`);
        }
        pending.push({ url: at, location });
        hop(target.href);
        continue;
      }
      if (res.status !== STATUS_OK) {
        await res.body?.cancel();
        throw new TypeError(`cannot load ${at}: HTTP ${res.status}`, { cause: new Error(`HTTP ${res.status}`) });
      }
      let bytes;
      try {
        bytes = new Uint8Array(await res.arrayBuffer());
      } catch (cause) {
        if (signal?.aborted) throw cause;
        throw loadError(at, timing, cause);
      }
      const sha256 = sha256Of(bytes);
      checkIntegrity(at, expected, sha256);
      const contentType = res.headers.get("content-type") ?? "";
      const mediaType = detectMediaType(at, contentType);
      writeCache(blobPath(sha256), bytes);
      writeCache(urlRecordPath(at), JSON.stringify({ url: at, status: STATUS_OK, contentType, typesUrl: null, sha256 }));
      flushRedirects();
      return { requestedUrl: url, finalUrl: at, bytes, sha256, mediaType };
    }
  }

  return { get };
}
