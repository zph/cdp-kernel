import type { DenoLoader, LockReader } from "./deno-loader.mjs";
import type { RemoteStore } from "./deno-remote.mjs";

export interface CompatLoaderHooks {
  fetch?: typeof fetch;
  npmInstall?: (dir: string, args: string[]) => Promise<{ status: number | null; stderr?: string }>;
}
/** The loader the kernel builds from a project config; `install()` is not called. */
export declare function createCompatLoader(options: {
  config: { configPath: string | null; importMap: { json: unknown; url: string } | null; lockPath: string | null; configError?: { path: string; reason: string } };
  hooks?: CompatLoaderHooks;
  env?: Record<string, string | undefined>;
  home?: string;
  log: (line: string) => void;
}): { loader: DenoLoader; store: RemoteStore; lockReader: LockReader };
