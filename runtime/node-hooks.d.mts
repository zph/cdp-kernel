export interface PackageSpecifier {
  name: string;
  range: string;
  subpath: string;
}

export function parsePackageSpecifier(spec: string): PackageSpecifier;
export function jsrToNpm(spec: string): PackageSpecifier;
export function aliasFor(name: string, range: string): string;
export type Installer = "npm" | "bun";
/** Where `installer` keeps its packages: $XDG_CACHE_HOME/cdp-kernel/<installer>, or CDPK_CACHE_DIR for npm. */
export function cacheDirPath(
  installer: Installer,
  env?: { [name: string]: string | undefined },
  home?: string,
): string;
export const IGNORE_SCRIPTS_FLAG: "--ignore-scripts";
/** `ignoreScripts` (DENOC-005) adds --ignore-scripts; it is off unless asked. */
export function installCommand(
  installer: Installer,
  alias: string,
  name: string,
  range: string,
  options?: { ignoreScripts?: boolean },
): { cmd: string; args: string[]; env?: { [name: string]: string } };
/** How to spawn an install command; on Windows, npm runs through cmd.exe. */
export function spawnCommand(
  cmd: string,
  args: string[],
  platform?: string,
): { cmd: string; args: string[]; shell: boolean };
/** Runs an install; `env` is added to the process environment. */
export type InstallRunner = (
  cmd: string,
  args: string[],
  cwd: string,
  env?: { [name: string]: string },
) => { status: number | null; stderr?: string; error?: Error };
export function ensureInstalled(
  pkg: { name: string; range: string },
  installer?: Installer,
  options?: { lockFile?: string | null; run?: InstallRunner; ignoreScripts?: boolean },
): { dir: string; alias: string };
/** ensureInstalled without blocking the event loop; `run` may return a promise. */
export function ensureInstalledAsync(
  pkg: { name: string; range: string },
  installer?: Installer,
  options?: {
    lockFile?: string | null;
    run?: (...args: Parameters<InstallRunner>) => ReturnType<InstallRunner> | Promise<ReturnType<InstallRunner>>;
    ignoreScripts?: boolean;
  },
): Promise<{ dir: string; alias: string }>;
/** spawnInstall without blocking the event loop. */
export function spawnInstallAsync(cmd: string, args: string[], cwd: string, env?: { [name: string]: string }): Promise<{ status: number | null; stderr?: string; error?: Error }>;
/** Where a package is installed in the cache, or null; never installs. */
export function installedPackageDir(
  pkg: { name: string; range: string },
  installer?: Installer,
  options?: { lockFile?: string | null },
): { dir: string; alias: string } | null;

export const LOCK_FILE: string;
export interface Lock {
  version: 1;
  packages: { [nameAtRange: string]: string };
}
export function findLockFile(dir: string): string | null;
export function readLock(path: string): Lock;
export function writeLock(path: string, lock: Lock): void;
export function withInstallLock<T>(dir: string, fn: () => T, options?: { timeoutMs?: number }): T;
export function withInstallLockAsync<T>(dir: string, fn: () => T | Promise<T>, options?: { timeoutMs?: number }): Promise<T>;
/** Compiles one TypeScript or JSX file with the esbuild binary at `binary`; `run` is replaceable in tests. */
export function compileTypeScript(
  source: string,
  filename: string,
  binary: string,
  run?: (cmd: string, args: string[], options: object) => { status: number | null; stdout: string; stderr: string; error?: Error },
  loader?: "ts" | "tsx" | "jsx",
): string;
export interface LoadResult {
  format?: string | null;
  source?: string | ArrayBuffer | ArrayBufferView | null;
  shortCircuit?: boolean;
}
/** The load hook: Node's own result unless its type stripping would reject the file; .tsx/.jsx always compiled. */
export function loadTypeScript(
  url: string,
  context: object,
  nextLoad: (url: string, context: object) => LoadResult,
  binary: string | undefined,
): LoadResult;
export function installNodeResolveHooks(urls: { shimUrl: string; replUrl: string }): void;

/** `uid`: omitted for this process's uid; null for a platform without POSIX uids (everything trusted). */
export interface TrustOptions {
  uid?: number | null;
}
/** AUDITFIX-001: owned by this uid or root, and not writable by group or other. */
export function isTrustedDir(dir: string, options?: TrustOptions): boolean;
/** AUDITFIX-002: `start` and its ancestors up to (not including) the first untrusted one. */
export function trustedAncestors(start: string, options?: TrustOptions): string[];
/** A stat for tests: the fields the trust checks read. */
export interface TrustStat {
  uid: number;
  mode: number;
  isDirectory(): boolean;
}
/** AUDITFIX-020: `path`'s real path is safe: every directory up to `/` trusted, a root sticky one allowed above a trusted one. */
export function isTrustedCandidate(
  path: string,
  options?: TrustOptions & { stat?: (path: string) => TrustStat; realpath?: (path: string) => string },
): boolean;
