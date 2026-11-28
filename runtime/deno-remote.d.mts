import type { DenoLock } from "./deno-lock.mjs";

export declare const DENO_CACHE_SUBDIR: "deno";
export declare const DENO_CACHE_LAYOUT: "v1";
export declare const DENO_CACHE_DIR_ENV: "CDPK_DENO_CACHE_DIR";
export declare const MAX_REDIRECTS: 10;
export declare const LOADER_FETCH_TIMEOUT_MS: 60000;
export declare const MEDIA_TYPE: Readonly<{ TS: "ts"; TSX: "tsx"; JS: "js"; JSX: "jsx"; JSON: "json"; DTS: "dts" }>;
export type MediaType = "ts" | "tsx" | "js" | "jsx" | "json" | "dts";

export interface RemoteResult {
  requestedUrl: string;
  finalUrl: string;
  bytes: Uint8Array;
  sha256: string;
  mediaType: MediaType;
}
export interface RemoteStore {
  get(url: string, opts?: { signal?: AbortSignal; expectedSha256?: string; refresh?: boolean }): Promise<RemoteResult>;
}

export declare function defaultCacheDir(env: Record<string, string | undefined>, home: string): string;
export declare function createRemoteStore(o: {
  cacheDir: string;
  lock: () => DenoLock | null;
  fetch?: typeof fetch;
  log: (line: string) => void;
  /** Default LOADER_FETCH_TIMEOUT_MS. */
  fetchTimeoutMs?: number;
}): RemoteStore;
