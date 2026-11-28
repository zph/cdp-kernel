import type { ImportMap } from "./deno-import-map.mjs";
import type { DenoLock } from "./deno-lock.mjs";
import type { RemoteStore } from "./deno-remote.mjs";

export declare const REMOTE_SPECIFIER_PREFIX: "@cdpk-remote/";
export declare const REMOTE_SPECIFIER_SUFFIX: ".js";
export declare const LOCAL_SPECIFIER_PREFIX: "@cdpk-local/";
export declare const REMOTE_NAMESPACE: "deno-remote";
export declare const LOCAL_NAMESPACE: "deno-local";
export declare const SOURCE_NAMESPACE: "deno-src";
export declare const ESM_SUFFIX: string;
export declare const CJS_GLOBALS_SUFFIX: string;
export declare const UMD_PROBE: RegExp;
export declare const REMOTE_TO_LOCAL_ERROR: string;
export declare const HTTPS_TO_HTTP_ERROR: string;
export declare const MODULE_KIND: Readonly<{ FILE: "file"; LOCAL: "local"; REMOTE: "remote" }>;

/** The snapshot id a prepared target names. */
export declare function snapshotIdOfTarget(target: string): string;

export interface Snapshot {
  id: string;
  kind: "file" | "local" | "remote";
  url: string;
  contents: string;
  deps: Map<string, string>;
  lockedSha256: string | null;
}

export interface LockReader {
  /** null: no lockfile. Throws `cannot use lockfile <path>: <reason>` for a bad one, on every call. */
  current(): DenoLock | null;
}
export declare function createLockReader(lockPath: string | null): LockReader;

export interface NpmLocation {
  dir: string;
  alias: string;
}
export type NpmEnsure = (pkg: { name: string; range: string }, options: { ignoreScripts: true }) => Promise<NpmLocation>;
/** The shared-cache installer: `bun add --exact --ignore-scripts`. `run` is replaceable in tests. */
export declare function createNpmEnsure(options?: { run?: Parameters<typeof import("./node-hooks.mjs").ensureInstalledAsync>[2] extends infer O ? (O extends { run?: infer R } ? R : never) : never }): NpmEnsure;

export interface DenoLoader {
  /** The importable target: an absolute path, `@cdpk-remote/...`, `@cdpk-local/...`, or the specifier unchanged. */
  prepare(specifier: string, referrer: string, options?: { signal?: AbortSignal }): Promise<string>;
  committed(): ReadonlyMap<string, Snapshot>;
  install(): void;
}

export declare function createDenoLoader(options: {
  configPath: string | null;
  importMap: ImportMap | null;
  lockPath: string | null;
  /** Share it with the store's `lock` getter; default: a reader over `lockPath`. */
  lockReader?: LockReader;
  store: RemoteStore;
  jsrUrl: string;
  npm: {
    ensure: NpmEnsure;
    /** Runs the per-lock `bun install --ignore-scripts` (tests inject it). */
    run?: (cmd: string, args: string[], cwd: string) => Promise<{ status: number | null; stderr?: string; error?: Error }>;
    /** Root of the per-lock projects; default: the Bun npm cache. */
    cacheDir?: string;
  };
  log?: (line: string) => void;
  semver?: { satisfies(version: string, range: string): boolean; order(a: string, b: string): number };
}): DenoLoader;
