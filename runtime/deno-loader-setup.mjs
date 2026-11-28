// DENOC-017, DENOC-021: builds the Deno-compat loader from a project config the way the kernel does (bootstrap's
// installBunCompat), without installing it as a Bun plugin. Shared by the corpus checker so both use one recipe.
import { homedir } from "node:os";
import { createDenoLoader, createLockReader, createNpmEnsure } from "./deno-loader.mjs";
import { createRemoteStore, defaultCacheDir } from "./deno-remote.mjs";
import { parseImportMap } from "./deno-import-map.mjs";
import { JSR_DEFAULT_URL, JSR_URL_ENV } from "./deno-jsr.mjs";

/**
 * @param {{ config: { configPath: string | null, importMap: { json: unknown, url: string } | null, lockPath: string | null, configError?: { path: string, reason: string } },
 *           hooks?: { fetch?: typeof fetch, npmInstall?: (dir: string, args: string[]) => Promise<{ status: number | null, stderr?: string }> },
 *           env?: Record<string, string | undefined>, home?: string, log: (line: string) => void }} options
 */
export function createCompatLoader({ config, hooks = {}, env = process.env, home = homedir(), log }) {
  // DENOC-003: a project config that exists but was rejected fails every remote, jsr: and npm: import, like a bad lockfile.
  const lockReader = config.configError
    ? {
        current() {
          throw new Error(`cannot use project config ${config.configError.path}: ${config.configError.reason}`);
        },
      }
    : createLockReader(config.lockPath);
  const importMap = config.importMap ? parseImportMap(config.importMap.json, config.importMap.url) : null;
  const store = createRemoteStore({
    cacheDir: defaultCacheDir(env, home),
    lock: () => lockReader.current(),
    fetch: hooks.fetch,
    log,
  });
  // The test installer takes (dir, args); the loader's runners take (cmd, args, cwd).
  const npmRun = hooks.npmInstall ? async (_cmd, args, cwd) => await hooks.npmInstall(cwd, args) : undefined;
  const loader = createDenoLoader({
    configPath: config.configPath,
    importMap,
    lockPath: config.lockPath,
    lockReader,
    store,
    jsrUrl: env[JSR_URL_ENV] || JSR_DEFAULT_URL,
    npm: { ensure: createNpmEnsure({ run: npmRun }), run: npmRun },
    log,
  });
  return { loader, store, lockReader };
}
