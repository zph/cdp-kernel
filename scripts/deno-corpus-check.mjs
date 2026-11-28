// DENOC-017, DENOC-021: resolves and transpiles every import of every code cell of a runbook corpus through the
// kernel's own loader, without evaluating anything.
//
//   bun --no-install --no-env-file --no-macros scripts/deno-corpus-check.mjs <dir> [--prefetch] [--json <out>]
//
// Per distinct notebook (dedupe by config path, notebook directory and code-cell contents) it builds the project's loader the way the
// kernel does (never `install()`ed), requires each cell to transform, then `prepare`s every import specifier with
// the kernel's referrer. That fetches into the real module cache (CDPK_DENO_CACHE_DIR or the default), so the plain
// check and `--prefetch` are the same run; `--prefetch` then repeats step 3 with a fresh loader whose network and
// npm installs throw, proving every graph loads from the cache (DENOC-006, DENOC-021).
//
// DENOC-019: this file never loads a corpus module. Corpus text is only transformed and handed to the loader,
// which builds with the API option `macros: false` (the defense for Bun.build and Bun.Transpiler: on Bun 1.4.5 the
// --no-macros flag only stops runtime-loaded macros, see the DENOC-019 tripwire); npm installs run with --ignore-scripts.
// The test hooks module (DENOC-020) is repo code under test/, loaded with `require` after a realpath check.
//
// Exit status: 0 every notebook resolved, 1 at least one FAIL, 2 usage error.
//
// Decisions the design leaves open:
//  - A cell that does not transform is a corpus defect (it fails on the oracle Deno too): printed as DEFECT, never FAIL.
//  - A lockfile that cannot be read fails the notebook once, as `cell 0` naming the lockfile (DENOC-003).
//  - Identical cells in different directories are checked separately: relative imports resolve per directory.

import { readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { DENO_KERNEL_NAME, cellSource, findNotebooks, isKnownBuiltin } from "./deno-corpus-discovery.mjs";
import { loadTypeStripper, cellImportSpecifiers, objectLiteralCandidate, transformCellForEval } from "../src/transform.ts";
import { DENO_CONFIG_STATE, denoConfigStatus } from "../src/deno-config.ts";
import { checkDenoTestHooks, compatConfigFor } from "../src/bun-target.ts";
import { createCompatLoader } from "../runtime/deno-loader-setup.mjs";
import { MODULE_KIND, snapshotIdOfTarget } from "../runtime/deno-loader.mjs";

const EXIT = Object.freeze({ OK: 0, FAILED: 1, USAGE: 2 });
const REPL_FILE = "$cdpk$repl.mjs";
const NO_PROJECT = "";
const PROJECT_CELL = 0;
const MAX_ERROR_CHARS = 600;
const OFFLINE_LABEL = "(offline)";

// N2: constructs whose behaviour differs in a module built by the loader (exposure report, not a failure).
const EXPOSURE_PATTERNS = Object.freeze([
  ["typeof require", /typeof\s+require\b/],
  ["__dirname", /\b__dirname\b/],
  ["__filename", /\b__filename\b/],
  ["typeof global", /typeof\s+global\b/],
  ["NODE_ENV", /\bNODE_ENV\b/],
]);
const LOG_KIND = Object.freeze({
  OPTIONAL_DYNAMIC: "optional-dynamic-import",
  NPM_VERSIONS: "npm-versions",
  OTHER: "log",
});
// The loader's error for a local file that is not on disk, raised for a file: target reached from a local module.
const MISSING_LOCAL_MODULE = /^Module not found "(file:\/\/[^"]+)"\.\s*Imported from: (?!https?:)/;
const NPM_VERSIONS_LINE = /^npm: .*(?:versions in|needs different versions)/;
const OPTIONAL_DYNAMIC_LINE = /^optional dynamic import /;

function usage(message) {
  if (message) console.error(message);
  console.error("usage: deno-corpus-check.mjs <dir> [--prefetch] [--json <out>] [--test-hooks <path under test/>]");
  process.exit(EXIT.USAGE);
}

function parseArgs(argv) {
  const args = { dir: null, prefetch: false, json: null, testHooks: null };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--prefetch") args.prefetch = true;
    else if (arg === "--json" || arg === "--test-hooks") {
      const value = argv[++i];
      if (!value) usage(`${arg} needs a path`);
      if (arg === "--json") args.json = value;
      else args.testHooks = value;
    } else if (args.dir === null && !arg.startsWith("--")) args.dir = arg;
    else usage(`unexpected argument: ${arg}`);
  }
  if (args.dir === null) usage("a corpus directory is required");
  return args;
}

// DENOC-020 (N16): only a module inside the repo's own test/ directory; no environment variable enables hooks.
function loadHooks(path) {
  if (path === null) return {};
  let real;
  try {
    real = checkDenoTestHooks(path);
  } catch (err) {
    console.error(err.message);
    process.exit(EXIT.USAGE);
  }
  return createRequire(import.meta.url)(real); // DENOC-019: path checked by checkDenoTestHooks
}

const messageOf = (error) => String(error?.message ?? error).replace(/\s*\n\s*/g, " | ").slice(0, MAX_ERROR_CHARS);

function offlineHooks() {
  return {
    fetch: async (input) => {
      throw new TypeError(`offline: fetch ${typeof input === "string" || input instanceof URL ? String(input) : input.url} attempted`);
    },
    npmInstall: async (dir) => ({ status: 1, stderr: `offline: npm install in ${dir} attempted` }),
  };
}

function discover(root) {
  const notices = [];
  const skipped = [];
  const notebooks = [];
  let otherKernel = 0;
  for (const path of findNotebooks(root, [], notices)) {
    let notebook;
    try {
      notebook = JSON.parse(readFileSync(path, "utf8"));
    } catch (err) {
      if (!(err instanceof SyntaxError)) throw err;
      skipped.push(path);
      continue;
    }
    if (notebook?.metadata?.kernelspec?.name !== DENO_KERNEL_NAME) {
      otherKernel++;
      continue;
    }
    const cells = [];
    (notebook.cells ?? []).forEach((cell, index) => {
      if (cell.cell_type === "code") cells.push({ number: index + 1, code: cellSource(cell) });
    });
    const configStatus = denoConfigStatus(dirname(path));
    const configPath = configStatus.state === DENO_CONFIG_STATE.none ? null : configStatus.state === DENO_CONFIG_STATE.usable ? configStatus.project.configPath : configStatus.path;
    notebooks.push({ path, dir: dirname(path), configPath, configStatus, cells });
  }
  return { notebooks, skipped, otherKernel, notices };
}

function distinctOf(notebooks) {
  const seen = new Set();
  return notebooks.filter((nb) => {
    const key = `${nb.configPath ?? NO_PROJECT}\0${nb.dir}\0${JSON.stringify(nb.cells.map((c) => c.code))}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

// DENOC-017: the loader hands bare, node: and bun: targets to Bun unchanged; resolve them (resolution only, nothing is
// evaluated) so an import the kernel would fail at import time fails the check too. node:/bun: names are checked
// against Bun's builtin list, bare names with Bun.resolveSync from the importing module's directory.
const BUN_HANDLED_TARGET = /^(?![./]|file:|https?:|@cdpk-)/;
const BUILTIN_SCHEME = /^(node|bun):/;
function checkFallThrough(target, referrerDir) {
  if (typeof target !== "string" || !BUN_HANDLED_TARGET.test(target)) return;
  if (BUILTIN_SCHEME.test(target)) {
    if (!isKnownBuiltin(target)) throw new TypeError(`unknown builtin module ${target}`);
    return;
  }
  try {
    Bun.resolveSync(target, referrerDir);
  } catch (err) {
    throw new TypeError(`cannot resolve ${target} from ${referrerDir}: ${messageOf(err)}`);
  }
}

/**
 * DENOC-017: the specifiers each module reachable from `target` (through the committed snapshots) hands to Bun
 * unchanged; [{module, specifier, error}] for those Bun cannot resolve. `seen` is shared across a notebook's cells.
 */
function checkReachable(committed, target, seen) {
  const failures = [];
  const queue = [snapshotIdOfTarget(target)];
  while (queue.length > 0) {
    const id = queue.pop();
    const snapshot = committed.get(id);
    if (snapshot === undefined || seen.has(id)) continue;
    seen.add(id);
    // A remote module has no directory of its own to resolve a bare name from; Deno does not resolve one there either.
    const dir = snapshot.kind === MODULE_KIND.REMOTE ? null : dirname(id);
    for (const [specifier, dep] of snapshot.deps) {
      const depId = snapshotIdOfTarget(dep);
      if (committed.has(depId)) {
        queue.push(depId);
        continue;
      }
      if (dir === null && !BUILTIN_SCHEME.test(dep)) continue;
      try {
        checkFallThrough(dep, dir ?? "");
      } catch (err) {
        failures.push({ module: id, specifier, error: messageOf(err) });
      }
    }
  }
  return failures;
}

/** The cell as the kernel would try it: an object-literal reading first, then as written. */
function transformable(code, transform) {
  const candidates = [objectLiteralCandidate(code), code].filter((c) => c !== null);
  let firstError;
  for (const candidate of candidates) {
    try {
      transformCellForEval(candidate, transform);
      return { code: candidate };
    } catch (err) {
      firstError ??= err;
    }
  }
  return { error: firstError };
}

function logKind(line) {
  if (OPTIONAL_DYNAMIC_LINE.test(line)) return LOG_KIND.OPTIONAL_DYNAMIC;
  if (NPM_VERSIONS_LINE.test(line)) return LOG_KIND.NPM_VERSIONS;
  return LOG_KIND.OTHER;
}

class Pass {
  constructor(hooks) {
    this.hooks = hooks;
    this.projects = new Map();
    this.logs = new Set();
    this.exposure = new Map();
    this.unlocked = new Set();
  }

  project(notebook) {
    const key = notebook.configPath ?? NO_PROJECT;
    let project = this.projects.get(key);
    if (project) return project;
    project = { scanned: new Set() };
    try {
      const status = notebook.configStatus;
      // DENOC-003: a rejected config fails every remote, jsr: and npm: import with the kernel's message; local imports load.
      const rejected = status.state === DENO_CONFIG_STATE.rejected;
      project.transform = status.state === DENO_CONFIG_STATE.usable ? status.project.transform : {};
      project.configRejected = rejected;
      const config = rejected
        ? { ...compatConfigFor({ configPath: null }), configError: { path: status.path, reason: status.reason } }
        : compatConfigFor({ configPath: notebook.configPath });
      Object.assign(project, createCompatLoader({ config, hooks: this.hooks, log: (line) => this.logs.add(line) }), { lockPath: config.lockPath });
    } catch (err) {
      project.error = err;
    }
    this.projects.set(key, project);
    return project;
  }

  /** DENOC-017: [{cell, specifier, error}] failures and [{cell, error}] corpus defects for one notebook. */
  async check(notebook) {
    const failures = [];
    const defects = [];
    const missing = [];
    const project = this.project(notebook);
    if (project.error) return { failures: [{ cell: PROJECT_CELL, specifier: notebook.configPath ?? notebook.path, error: messageOf(project.error) }], defects, missing };
    try {
      if (!project.configRejected) project.lockReader.current();
    } catch (err) {
      return { failures: [{ cell: PROJECT_CELL, specifier: project.lockPath ?? notebook.path, error: messageOf(err) }], defects, missing };
    }
    const referrer = pathToFileURL(join(notebook.dir, REPL_FILE)).href;
    const reached = new Set();
    for (const { number, code } of notebook.cells) {
      const outcome = transformable(code, project.transform);
      if (outcome.error) {
        defects.push({ cell: number, error: messageOf(outcome.error) });
        continue;
      }
      let specifiers;
      try {
        specifiers = cellImportSpecifiers(outcome.code, project.transform);
      } catch (err) {
        defects.push({ cell: number, error: messageOf(err) });
        continue;
      }
      for (const { specifier } of specifiers) {
        try {
          const target = await project.loader.prepare(specifier, referrer);
          checkFallThrough(target, notebook.dir);
          for (const f of checkReachable(project.loader.committed(), target, reached)) {
            failures.push({ cell: number, specifier: `${f.module}: ${f.specifier}`, error: f.error });
          }
        } catch (err) {
          const gone = err instanceof TypeError ? MISSING_LOCAL_MODULE.exec(String(err.message)) : null;
          if (gone) missing.push({ cell: number, specifier, path: fileURLToPath(gone[1]) });
          else failures.push({ cell: number, specifier, error: messageOf(err) });
        }
      }
    }
    this.report(project);
    return { failures, defects, missing };
  }

  // N2 and L7: what the committed snapshots contain and which remote modules the lock does not pin.
  report(project) {
    for (const [id, snapshot] of project.loader.committed()) {
      if (project.scanned.has(id)) continue;
      project.scanned.add(id);
      const found = EXPOSURE_PATTERNS.filter(([, pattern]) => pattern.test(snapshot.contents)).map(([name]) => name);
      if (found.length > 0) this.exposure.set(id, found);
      if (snapshot.kind === "remote" && snapshot.lockedSha256 === null) this.unlocked.add(snapshot.url);
    }
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const root = resolve(args.dir);
  const hooks = loadHooks(args.testHooks);
  await loadTypeStripper("esbuild");

  const { notebooks, skipped, otherKernel, notices } = discover(root);
  for (const notice of notices) console.log(notice);
  for (const path of skipped) console.log(`skipped: not valid JSON: ${path}`);
  const distinct = distinctOf(notebooks);

  const first = new Pass(hooks);
  const results = [];
  let defectCount = 0;
  for (const notebook of distinct) {
    const { failures, defects, missing } = await first.check(notebook);
    results.push({ notebook, failures });
    if (failures.length === 0) console.log(`OK ${notebook.path}`);
    for (const f of failures) console.log(`FAIL ${notebook.path} cell ${f.cell}: ${f.specifier}: ${f.error}`);
    for (const m of missing) {
      defectCount++;
      console.log(`DEFECT ${notebook.path} cell ${m.cell}: ${m.specifier}: missing module ${m.path} (fails on Deno too; not counted)`);
    }
    for (const d of defects) {
      defectCount++;
      console.log(`DEFECT ${notebook.path} cell ${d.cell}: corpus defect (the cell does not parse; not counted as a failure): ${d.error}`);
    }
  }
  const distinctByCells = new Set(notebooks.map((nb) => JSON.stringify(nb.cells.map((c) => c.code)))).size;
  const failed = results.filter((r) => r.failures.length > 0).length;

  const infos = [];
  for (const [id, found] of [...first.exposure].sort(([a], [b]) => (a < b ? -1 : 1))) infos.push(`INFO exposure ${id}: ${found.join(", ")}`);
  for (const url of [...first.unlocked].sort()) infos.push(`INFO no lock entry: ${url}`);
  for (const line of [...first.logs].sort()) infos.push(`INFO ${logKind(line)}: ${line}`);
  for (const line of infos) console.log(line);

  // DENOC-021: under --prefetch a literal dynamic import that could not be fetched leaves the cache short of a module
  // the corpus needs, so it is a failure in both passes (a plain check keeps the INFO line).
  const droppedImports = (pass) => [...pass.logs].filter((line) => logKind(line) === LOG_KIND.OPTIONAL_DYNAMIC).sort();
  let prefetchFailed = 0;
  let offlineFailed = 0;
  if (args.prefetch) {
    const online = droppedImports(first);
    prefetchFailed += online.length;
    for (const line of online) console.log(`FAIL ${line}`);
    const offline = new Pass(offlineHooks());
    for (const notebook of distinct) {
      const { failures } = await offline.check(notebook);
      if (failures.length > 0) offlineFailed++;
      for (const f of failures) console.log(`FAIL ${OFFLINE_LABEL} ${notebook.path} cell ${f.cell}: ${f.specifier}: ${f.error}`);
    }
    const offlineDropped = droppedImports(offline);
    prefetchFailed += offlineDropped.length;
    for (const line of offlineDropped) console.log(`FAIL ${OFFLINE_LABEL} ${line}`);
    console.log(`offline: ${distinct.length - offlineFailed} of ${distinct.length} distinct notebooks load from the cache`);
  }

  const counts = (kind) => infos.filter((line) => line.startsWith(`INFO ${kind}`)).length;
  console.log(
    `deno notebooks: ${notebooks.length} found, ${distinctByCells} distinct by cell code (each checked in its own directory), ` +
      `${distinct.length - failed} OK, ${failed} failed`,
  );
  console.log(`not checked: ${otherKernel} notebooks whose kernelspec is not deno, ${skipped.length} not valid JSON`);
  console.log(`${defectCount} DEFECT line(s) not counted`);
  console.log(
    `info: ${first.unlocked.size} remote without lock entry, ${first.exposure.size} module(s) with exposed constructs, ` +
      `${counts(LOG_KIND.NPM_VERSIONS)} npm version note(s), ${counts(LOG_KIND.OPTIONAL_DYNAMIC)} optional dynamic import(s) failed`,
  );

  if (args.json) {
    writeFileSync(
      args.json,
      JSON.stringify({ corpus: root, found: notebooks.length, distinct: distinct.length, failed, offlineFailed, prefetchFailed, defects: defectCount, info: infos }, null, 2) + "\n",
    );
  }
  process.exit(failed > 0 || offlineFailed > 0 || prefetchFailed > 0 ? EXIT.FAILED : EXIT.OK);
}

await main();
