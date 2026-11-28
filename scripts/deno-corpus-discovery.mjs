// Notebook discovery shared by deno-corpus-scan.mjs and deno-corpus-check.mjs (DENOC-016, DENOC-017).
import { readdirSync, realpathSync, statSync } from "node:fs";
import { builtinModules } from "node:module";
import { join, sep } from "node:path";

export const DENO_KERNEL_NAME = "deno";
export const NOTEBOOK_EXTENSION = ".ipynb";
export const SKIPPED_DIRECTORIES = new Set([
  "node_modules", ".git", "dist", "build", "target", "out", ".venv", "venv", "__pycache__", ".ipynb_checkpoints", ".next", ".cache",
]);

// Skipped directories whose name suggests build output but may hold real runbooks: reported when they hold notebooks.
const BUILD_NAMED_DIRECTORIES = new Set(["dist", "build", "target", "out", ".next", ".cache"]);

// DENOC-016, DENOC-017: Bun's own builtin list (`node:` names with or without the prefix, plus the `bun:` modules);
// `node:test` is a `node:`-only module that Bun resolves but does not list.
const NODE_SCHEME = "node:";
const BUN_SCHEME = "bun:";
const NODE_PREFIX_ONLY_BUILTINS = Object.freeze(["test", "test/reporters"]);
const KNOWN_BUILTINS = new Set([...builtinModules, ...builtinModules.map((name) => name.replace(/^node:/, "")), ...NODE_PREFIX_ONLY_BUILTINS]);

/** True when `specifier` (`node:fs`, `bun:sqlite`, ...) names a builtin module Bun resolves. */
export function isKnownBuiltin(specifier) {
  if (specifier.startsWith(NODE_SCHEME)) return KNOWN_BUILTINS.has(specifier.slice(NODE_SCHEME.length));
  if (specifier.startsWith(BUN_SCHEME)) return builtinModules.includes(specifier);
  return false;
}

function countNotebooks(dir) {
  let n = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) n += countNotebooks(join(dir, entry.name));
    else if (entry.isFile() && entry.name.endsWith(NOTEBOOK_EXTENSION)) n++;
  }
  return n;
}

/**
 * Notebook paths under `dir`; every directory it does not enter is described in `notices` (INFO lines). A symlinked
 * notebook whose realpath is inside the root is followed once (deduplicated by realpath) and listed; one pointing
 * outside the root is listed as skipped.
 */
export function findNotebooks(dir, found = [], notices = [], state = null) {
  const walk = state ?? { realRoot: realpathSync(dir), seen: new Set() };
  for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
    const path = join(dir, entry.name);
    if (entry.isSymbolicLink()) {
      let target;
      let real;
      try {
        target = statSync(path);
        real = realpathSync(path);
      } catch (err) {
        notices.push(`INFO skipped unreadable symlink: ${path}: ${err.message}`);
        continue;
      }
      if (target.isDirectory()) notices.push(`INFO skipped symlinked directory: ${path}`);
      else if (target.isFile() && entry.name.endsWith(NOTEBOOK_EXTENSION)) {
        if (real === walk.realRoot || real.startsWith(walk.realRoot + sep)) {
          notices.push(`INFO symlinked notebook ${path} -> ${real}`);
          if (!walk.seen.has(real)) {
            walk.seen.add(real);
            found.push(path);
          }
        } else {
          notices.push(`INFO skipped symlinked notebook ${path} -> ${real}: outside the corpus`);
        }
      }
    } else if (entry.isDirectory()) {
      if (!SKIPPED_DIRECTORIES.has(entry.name)) {
        findNotebooks(path, found, notices, walk);
      } else if (BUILD_NAMED_DIRECTORIES.has(entry.name)) {
        const n = countNotebooks(path);
        if (n > 0) notices.push(`INFO skipped directory ${path}: ${n} ${NOTEBOOK_EXTENSION} file(s)`);
      }
    } else if (entry.isFile() && entry.name.endsWith(NOTEBOOK_EXTENSION)) {
      if (!walk.seen.has(realpathSync(path))) {
        walk.seen.add(realpathSync(path));
        found.push(path);
      }
    }
  }
  return found;
}

export function cellSource(cell) {
  return Array.isArray(cell.source) ? cell.source.join("") : String(cell.source ?? "");
}
