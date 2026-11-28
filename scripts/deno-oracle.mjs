#!/usr/bin/env node
// Finds the Deno the differential tests treat as the oracle (DENOC-018).
// Never installs anything. Usage: deno-oracle.mjs [--path]; exit 2 with a message when unusable.
// The data-directory logic duplicates jupyterDataDir in src/stable-install.ts, which this plain-node
// script does not import so that it runs without TypeScript stripping.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir, platform as osPlatform } from "node:os";
import { delimiter, join, resolve } from "node:path";
import process from "node:process";

export const DENO_ORACLE_VERSION = "2.1.10";
const VERSION_PREFIX = `deno ${DENO_ORACLE_VERSION} `;
const EXIT_UNAVAILABLE = 2;
const SYSTEM_DATA_DIRS = ["/usr/local/share/jupyter", "/usr/share/jupyter"];
const KERNELSPEC_NAME = "deno";
const SAVED_SPEC_PARTS = ["cdp-kernel", "replaced-kernelspecs", KERNELSPEC_NAME, "kernel.json"];

function userDataDir(env, platform, home) {
  if (env.JUPYTER_DATA_DIR) return resolve(env.JUPYTER_DATA_DIR);
  if (platform === "win32") return resolve(env.APPDATA ?? home, "jupyter");
  if (platform === "darwin") return join(home, "Library", "Jupyter");
  return resolve(env.XDG_DATA_HOME ?? join(home, ".local", "share"), "jupyter");
}

function readJson(path) {
  if (!existsSync(path)) return undefined;
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch (err) {
    throw new Error(`cannot read ${path}: ${err.message}`, { cause: err });
  }
}

function kernelspecOracle(env, platform, home) {
  const userDir = userDataDir(env, platform, home);
  const dirs = [...(env.JUPYTER_PATH ?? "").split(delimiter).filter(Boolean), userDir, ...SYSTEM_DATA_DIRS];
  for (const dir of dirs) {
    const spec = readJson(join(dir, "kernels", KERNELSPEC_NAME, "kernel.json"));
    if (!spec) continue;
    if (spec.metadata?.asDeno === true) {
      // Ours: the kernelspec we replaced is the real Deno's.
      const saved = readJson(join(userDir, ...SAVED_SPEC_PARTS));
      return saved?.argv?.[0];
    }
    return spec.argv?.[0];
  }
  return undefined;
}

function pathOracle(env) {
  for (const dir of (env.PATH ?? "").split(delimiter).filter(Boolean)) {
    const candidate = join(dir, "deno");
    if (existsSync(candidate)) return candidate;
  }
  return undefined;
}

function versionLine(path) {
  try {
    return execFileSync(path, ["--version"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).split("\n")[0];
  } catch {
    return undefined;
  }
}

/** The oracle Deno `{path, version}`; throws when none is Deno DENO_ORACLE_VERSION. */
export function findOracle({ env = process.env, platform = osPlatform(), home = homedir() } = {}) {
  const path = env.DENO_ORACLE || kernelspecOracle(env, platform, home) || pathOracle(env);
  const line = path ? versionLine(path) : undefined;
  if (!path || line === undefined || !line.startsWith(VERSION_PREFIX)) {
    throw new Error(
      `oracle Deno is ${path ?? "(none found)"} ${line ?? "missing"}; tests need Deno ${DENO_ORACLE_VERSION} (DENO_ORACLE_VERSION). Install it and set DENO_ORACLE`,
    );
  }
  return { path, version: DENO_ORACLE_VERSION };
}

function main(argv) {
  try {
    const { path, version } = findOracle();
    console.log(argv.includes("--path") ? path : `${path} ${version}`);
    return 0;
  } catch (err) {
    console.error(err.message);
    return EXIT_UNAVAILABLE;
  }
}

if (process.argv[1] && import.meta.url === `file://${process.argv[1]}`) {
  process.exitCode = main(process.argv.slice(2));
}
