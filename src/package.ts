// How cdp-kernel was installed, and what follows from it.
//
// It ships three ways: an npm package run by Node (compiled dist/), a JSR
// package run by Deno (TypeScript fetched from https://jsr.io), and a local
// checkout run by either. Two things depend on which:
//   - the kernelspec argv that relaunches the kernel, and
//   - where the target runtime loads runtime/*.mjs from. A Node target can't
//     import its bootstrap from an https URL, so a JSR install copies those
//     files into a local cache first.

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, sep } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

/** Kept equal to package.json and deno.jsonc by test/package.test.ts. */
export const VERSION = "0.16.0";

/**
 * The UTC day this version was released, set with VERSION. The publish
 * workflow refuses a tag unless it's today or yesterday, so it can't go
 * stale: see dependencyCutoff.
 */
export const RELEASE_DATE = "2026-11-26";

/**
 * Deno blocks packages less than 24 hours old (minimum dependency age), so
 * a kernelspec relaunching a release from JSR would fail on release day. It
 * relaunches with this cutoff instead (#12): anything published up to two
 * days after the release is allowed (the release itself included, however
 * late in the day its tag was pushed), and nothing newer ever is.
 */
export function dependencyCutoff(releaseDate: string = RELEASE_DATE): string {
  const day = new Date(`${releaseDate}T00:00:00Z`);
  if (Number.isNaN(day.getTime())) throw new Error(`not a date: ${releaseDate}`);
  day.setUTCDate(day.getUTCDate() + 2);
  return day.toISOString().slice(0, 10);
}

export const RUNTIME_FILES = [
  "bootstrap.mjs",
  "bun-channel.mjs",
  "checkpoint.mjs",
  "evaluator.mjs",
  "frames.mjs",
  "primordials.mjs",
  "introspect.mjs",
  "workerd-worker.mjs",
  "display.mjs",
  "comm.mjs",
  "host.mjs",
  "widget.mjs",
  "table.mjs",
  "table-paging.mjs",
  "sql.mjs",
  "chart.mjs",
  "node-hooks.mjs",
  "deno-compat.mjs",
  "deno-command.mjs",
  "deno-errors.mjs",
  "deno-import-map.mjs",
  "deno-lock.mjs",
  "deno-jsr.mjs",
  "deno-remote.mjs",
  "deno-loader.mjs",
  "bunfig-empty.toml",
  "deno-members.mjs",
  "node-modules-resolve.mjs",
] as const;

export type HostRuntime = "node" | "deno";

export function hostRuntime(): HostRuntime {
  return process.versions.deno === undefined ? "node" : "deno";
}

/** Where the CLI module was loaded from. */
export type Origin =
  | { kind: "file"; path: string }
  | { kind: "jsr"; specifier: string }
  | { kind: "remote"; url: string };

const JSR_URL = /^https:\/\/jsr\.io\/(@[^/]+\/[^/]+)\/([^/]+)\//;

/** `moduleUrl` is the CLI's import.meta.url. */
export function moduleOrigin(moduleUrl: string): Origin {
  if (moduleUrl.startsWith("file:")) return { kind: "file", path: fileURLToPath(moduleUrl) };
  const jsr = JSR_URL.exec(moduleUrl);
  // Pin the exact version so an installed kernelspec keeps running the
  // release it was installed from.
  if (jsr) return { kind: "jsr", specifier: `jsr:${jsr[1]}@${jsr[2]}/cli` };
  return { kind: "remote", url: moduleUrl };
}

/** The command a kernelspec runs to start this kernel. */
export function kernelArgv(host: HostRuntime, execPath: string, origin: Origin, args: string[]): string[] {
  if (origin.kind === "remote") {
    throw new Error(`cdp-kernel was loaded from ${origin.url}; install it from npm or JSR, or run a local checkout`);
  }
  if (host === "node") {
    if (origin.kind !== "file") throw new Error("a JSR install must be run with Deno");
    return [execPath, origin.path, ...args];
  }
  // Deno: a checkout needs its deno.jsonc import map; a JSR package brings
  // its own, so skip whatever config the notebook's directory has.
  const flags = origin.kind === "jsr"
    ? ["--no-config", "--no-lock", `--min-dep-age=${dependencyCutoff()}`]
    : ["--no-lock"];
  const entry = origin.kind === "jsr" ? origin.specifier : origin.path;
  return [execPath, "run", "--allow-all", ...flags, entry, ...args];
}

export function cacheRoot(): string {
  const base = process.env.XDG_CACHE_HOME || join(homedir(), ".cache");
  return join(base, "cdp-kernel");
}

export type FetchText = (url: string) => Promise<string>;

async function fetchText(url: string): Promise<string> {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`fetching ${url}: ${res.status} ${res.statusText}`);
  return await res.text();
}

/** True when a file: URL points inside a node_modules directory (an npm install). */
export function isInsideNodeModules(url: string): boolean {
  return url.startsWith("file:") && fileURLToPath(url).split(sep).includes("node_modules");
}

function readLocal(url: string): Promise<string> {
  return Promise.resolve(readFileSync(fileURLToPath(url), "utf8"));
}

/**
 * A local directory holding runtime/*.mjs. `baseUrl` is the runtime/
 * directory's URL relative to the calling module. A file: URL is used in
 * place unless `copy` is set; anything else is copied once into a cache
 * keyed by version and URL.
 *
 * `copy` exists for Deno targets of an npm install: Deno resolves imports
 * made by a module under node_modules as npm-package imports, without the
 * notebook project's import map, so the bootstrap must load from outside it.
 */
export async function runtimeDir(
  baseUrl: string,
  cache: string = cacheRoot(),
  get: FetchText = fetchText,
  { copy = false }: { copy?: boolean } = {},
): Promise<string> {
  const local = baseUrl.startsWith("file:");
  if (local && !copy) return fileURLToPath(baseUrl);
  if (local) get = readLocal;
  const key = createHash("sha256").update(baseUrl).digest("hex").slice(0, 12);
  const dir = join(cache, "runtime", `${VERSION}-${key}`);
  if (RUNTIME_FILES.every((name) => existsSync(join(dir, name)))) return dir;
  // Fill a sibling directory, then rename, so a half-copied cache is never
  // picked up by the check above.
  const staging = `${dir}.${process.pid}.tmp`;
  mkdirSync(staging, { recursive: true });
  try {
    for (const name of RUNTIME_FILES) {
      writeFileSync(join(staging, name), await get(new URL(name, baseUrl).href));
    }
  } catch (err) {
    rmSync(staging, { recursive: true, force: true });
    throw err;
  }
  try {
    renameSync(staging, dir);
  } catch (err) {
    // Another kernel finished first; theirs is complete.
    if (!RUNTIME_FILES.every((name) => existsSync(join(dir, name)))) throw err;
  }
  return dir;
}
