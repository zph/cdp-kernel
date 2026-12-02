// @ts-self-types="./deno-loader.d.mts"
// Deno module loading on Bun (design D1, D2, D4, D5, D8, 17.1). Bun-only: `Bun.build`, `Bun.plugin`, `Bun.semver`.
// Every module that can hold a Deno-style specifier (project files, remote and jsr modules, files outside the
// project or behind symlinks) is read once by `prepare`, passed through one `Bun.build` pass that rewrites every
// specifier, and served from an in-memory snapshot by the runtime plugin. A prepare session is transactional:
// Bun caches a failed load forever, so everything that can fail happens before Bun sees the module (DENOC-006).
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { dirname, extname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { resolveImport } from "./deno-import-map.mjs";
import { JSR_CHECKSUM_PREFIX, parseJsrSpecifier, pickVersion, resolveExport } from "./deno-jsr.mjs";
import { lockKey, npmGraphHash, npmProjectFromLock, parseDenoLock } from "./deno-lock.mjs";
import { MEDIA_TYPE } from "./deno-remote.mjs";
import {
  IGNORE_SCRIPTS_FLAG,
  cacheDirPath,
  ensureInstalledAsync,
  parsePackageSpecifier,
  spawnInstallAsync,
  withInstallLockAsync,
} from "./node-hooks.mjs";

export const REMOTE_SPECIFIER_PREFIX = "@cdpk-remote/";
export const REMOTE_SPECIFIER_SUFFIX = ".js";
export const LOCAL_SPECIFIER_PREFIX = "@cdpk-local/";
export const REMOTE_NAMESPACE = "deno-remote";
export const LOCAL_NAMESPACE = "deno-local";
export const SOURCE_NAMESPACE = "deno-src";
export const ESM_SUFFIX = "\nexport {};\n";
export const CJS_GLOBALS_SUFFIX = "var exports, module;\n";
export const UMD_PROBE = /\btypeof\s+(exports|module)\b/;
export const REMOTE_TO_LOCAL_ERROR = "Remote modules are not allowed to import local modules. Consider using a dynamic import instead.";
export const HTTPS_TO_HTTP_ERROR = "Modules imported via https are not allowed to import http modules.";

const ENTRY_SPECIFIER = "virtual:cdpk-deno-entry";
const ENTRY_FILTER = /^virtual:cdpk-deno-entry$/;
const REDECLARED_ERROR = /has already been declared/;
const SOURCE_MAP = /(\/\/# sourceMappingURL=data:application\/json;base64,)([A-Za-z0-9+/=]+)/;
const PLUGIN_NAME = "cdpk-deno-loader";
const UTF8 = "utf8";
const BASE64 = "base64";
const NODE_MODULES_SEGMENT = "/node_modules/";
const NODE_ENV_DEFINE = "process.env.NODE_ENV";
const NPM_PREFIX = "npm:";
const JSR_PREFIX = "jsr:";
const HTTP_URL = /^https?:/i;
const SCHEME = /^[a-z][a-z0-9+.-]*:/i;
const LOCK_PROJECT_DIR = "deno-lock";
const COMPLETE_MARKER = ".complete";
const NODE_MODULES_DIR = "node_modules";
const SCOPE_PREFIX = "@";
const HIDDEN_PREFIX = ".";
const PACKAGE_JSON = "package.json";
const NPMRC = "@jsr:registry=https://npm.jsr.io\n";
const BUN_INSTALL_ARGS = Object.freeze(["install", IGNORE_SCRIPTS_FLAG]);
const ABORT_ERROR_NAME = "AbortError";
const EMPTY_IMPORT_MAP = Object.freeze({ imports: [], scopes: [] });
const PROJECT_FILE_EXTENSIONS = "\\.[cm]?[jt]sx?$";
const JSR_FILE_PATH = /^(@[^/]+\/[^/]+)\/([^/]+)(\/.+)$/;

/** How a module is served; `kind` of a module reference and of its snapshot. */
export const MODULE_KIND = Object.freeze({ FILE: "file", LOCAL: "local", REMOTE: "remote" });
const LOCAL_CLASS = Object.freeze({ NATIVE: "native", ...MODULE_KIND });
const IMPORT_KIND = Object.freeze({ DYNAMIC: "dynamic-import", STATIC: "import-statement" });

const LOADER_BY_EXTENSION = Object.freeze({
  ".ts": "ts",
  ".mts": "ts",
  ".cts": "ts",
  ".tsx": "tsx",
  ".js": "js",
  ".mjs": "js",
  ".cjs": "js",
  ".jsx": "jsx",
});
const LOADER_BY_MEDIA_TYPE = Object.freeze({
  [MEDIA_TYPE.TS]: "ts",
  [MEDIA_TYPE.TSX]: "tsx",
  [MEDIA_TYPE.JS]: "js",
  [MEDIA_TYPE.JSX]: "jsx",
});

const encodeTarget = (prefix, id) => `${prefix}${encodeURIComponent(id)}${REMOTE_SPECIFIER_SUFFIX}`;
const decodeTarget = (prefix, specifier) => decodeURIComponent(specifier.slice(prefix.length, -REMOTE_SPECIFIER_SUFFIX.length));
const messageOf = (error) => String(error?.message ?? error);

/** The snapshot id a prepared target names: `@cdpk-remote/`/`@cdpk-local/` decoded, any other target as is. */
export function snapshotIdOfTarget(target) {
  if (target.startsWith(REMOTE_SPECIFIER_PREFIX)) return decodeTarget(REMOTE_SPECIFIER_PREFIX, target);
  if (target.startsWith(LOCAL_SPECIFIER_PREFIX)) return decodeTarget(LOCAL_SPECIFIER_PREFIX, target);
  return target;
}

/** DENOC-003: the lockfile, re-read when its mtime or size changes; a bad lock throws on every use (fail closed). */
export function createLockReader(lockPath) {
  let cached = null;
  return {
    current() {
      if (!lockPath) return null;
      let stat;
      try {
        stat = statSync(lockPath);
      } catch (error) {
        if (error?.code === "ENOENT") {
          cached = null;
          return null;
        }
        throw new Error(`cannot use lockfile ${lockPath}: ${messageOf(error)}`);
      }
      if (cached === null || cached.mtimeMs !== stat.mtimeMs || cached.size !== stat.size) {
        cached = { mtimeMs: stat.mtimeMs, size: stat.size, lock: null, error: null };
        try {
          cached.lock = parseDenoLock(readFileSync(lockPath, UTF8), lockPath, stat);
        } catch (error) {
          cached.error = error?.message?.startsWith("cannot use lockfile") ? error : new Error(`cannot use lockfile ${lockPath}: ${messageOf(error)}`);
        }
      }
      if (cached.error) throw cached.error;
      return cached.lock;
    },
  };
}

/** DENOC-005: the shared-cache installer (no lock, or a specifier the lock does not pin): `bun add --exact --ignore-scripts`. */
export function createNpmEnsure({ run } = {}) {
  return ({ name, range }, { ignoreScripts }) => ensureInstalledAsync({ name, range }, "bun", { ignoreScripts, run });
}

function fixSourceMap(text, display) {
  const match = SOURCE_MAP.exec(text);
  if (match === null) return text;
  const map = JSON.parse(Buffer.from(match[2], BASE64).toString(UTF8));
  map.sources = [display];
  return text.slice(0, match.index) + match[1] + Buffer.from(JSON.stringify(map)).toString(BASE64) + text.slice(match.index + match[0].length);
}

const isAbort = (error, signal) => signal?.aborted === true || error?.name === ABORT_ERROR_NAME;

export function createDenoLoader({ configPath, importMap, lockPath, lockReader, store, jsrUrl, npm, log = console.error, semver = Bun.semver }) {
  const map = importMap ?? EMPTY_IMPORT_MAP;
  const locks = lockReader ?? createLockReader(lockPath);
  const jsrBase = jsrUrl.endsWith("/") ? jsrUrl : `${jsrUrl}/`;
  const configDirRaw = configPath ? dirname(configPath) : null;
  const configDirReal = configDirRaw ? realpathSync(configDirRaw) : null;
  /** id -> Snapshot, for the runtime's life (design 4.5). */
  const complete = new Map();
  const jsrVersionMetas = new Map();
  const lockProjects = new Map();
  let tail = Promise.resolve();
  let installed = false;

  // DENOC-006: sessions are serialized by a promise chain, so none interleaves another. A waiter whose own signal
  // aborts rejects at once; it never takes its turn.
  function exclusive(task, signal) {
    const turn = tail;
    let finished;
    tail = new Promise((resolve) => (finished = resolve));
    return new Promise((resolve, reject) => {
      const onAbort = () => reject(signal.reason);
      if (signal) {
        if (signal.aborted) onAbort();
        else signal.addEventListener("abort", onAbort, { once: true });
      }
      turn.then(async () => {
        signal?.removeEventListener("abort", onAbort);
        try {
          signal?.throwIfAborted();
          resolve(await task());
        } catch (error) {
          reject(error);
        } finally {
          finished();
        }
      });
    });
  }

  // --- paths (DENOC-007, N12) -------------------------------------------------------------------------------
  // A config dir reached through a symlinked prefix (macOS temp dirs) is the same dir as its realpath.
  function normalizePath(path) {
    if (configDirRaw !== configDirReal && (path === configDirRaw || path.startsWith(`${configDirRaw}/`))) {
      return configDirReal + path.slice(configDirRaw.length);
    }
    return path;
  }
  function denormalizePath(path) {
    if (configDirRaw !== configDirReal && (path === configDirReal || path.startsWith(`${configDirReal}/`))) {
      return configDirRaw + path.slice(configDirReal.length);
    }
    return path;
  }
  // DENOC-007 (N12): FILE is served by the project filter; LOCAL (outside the project, or reached through a
  // symlink) by the deno-local namespace under its link path; NATIVE (node_modules, JSON, ...) is left to Bun.
  function classifyLocal(path) {
    if (!(extname(path) in LOADER_BY_EXTENSION) || path.includes(NODE_MODULES_SEGMENT)) return LOCAL_CLASS.NATIVE;
    const underProject = configDirReal !== null && path.startsWith(`${configDirReal}/`);
    return underProject && realpathSync(path) === path ? LOCAL_CLASS.FILE : LOCAL_CLASS.LOCAL;
  }
  function localModule(path, kind) {
    return { id: path, kind, url: pathToFileURL(path).href, display: path, remote: false, loader: LOADER_BY_EXTENSION[extname(path)] };
  }
  const mapReferrer = (from) => (from.remote ? from.url : pathToFileURL(denormalizePath(from.id)).href);

  // --- lock, remote and jsr ---------------------------------------------------------------------------------
  const lockCurrent = () => locks.current();

  // DENOC-004 (D5): a jsr file must match its manifest checksum, with or without a lockfile.
  async function jsrChecksumFor(url, signal) {
    if (!url.startsWith(jsrBase)) return undefined;
    const match = JSR_FILE_PATH.exec(url.slice(jsrBase.length));
    if (match === null) return undefined;
    const [, pkg, version, path] = match;
    const meta = await jsrVersionMeta(pkg, version, signal);
    const checksum = meta.manifest?.[path]?.checksum;
    if (typeof checksum !== "string" || !checksum.startsWith(JSR_CHECKSUM_PREFIX)) {
      throw new Error(`integrity check failed for ${url}: ${path} is not in the manifest of ${pkg}@${version}`);
    }
    return checksum.slice(JSR_CHECKSUM_PREFIX.length);
  }

  async function jsrVersionMeta(pkg, version, signal) {
    const key = `${pkg}@${version}`;
    const known = jsrVersionMetas.get(key);
    if (known !== undefined) return known;
    const url = `${jsrBase}${pkg}/${version}_meta.json`;
    const expectedSha256 = lockCurrent()?.jsrIntegrity.get(key);
    const got = await store.get(url, { signal, expectedSha256 });
    const meta = JSON.parse(new TextDecoder().decode(got.bytes));
    jsrVersionMetas.set(key, meta);
    return meta;
  }

  async function jsrPickVersion(spec, pkg, range, signal) {
    const read = async (refresh) => JSON.parse(new TextDecoder().decode((await store.get(`${jsrBase}${pkg}/meta.json`, { signal, refresh })).bytes));
    let meta = await read(false);
    let version = pickVersion(meta, range, semver);
    if (version === null) {
      // DENOC-006: the cached package listing is refetched only when it has no satisfying version.
      meta = await read(true);
      version = pickVersion(meta, range, semver);
    }
    if (version === null) {
      throw new TypeError(`cannot resolve ${spec}: no version of ${pkg} satisfies "${range ?? "*"}" (versions: ${Object.keys(meta.versions ?? {}).join(", ")})`);
    }
    return version;
  }

  async function fetchRemote(url, signal) {
    return store.get(url, { signal, expectedSha256: await jsrChecksumFor(url, signal) });
  }

  // --- npm (DENOC-005, N7) ------------------------------------------------------------------------------------
  const versionCount = (lock, name) => [...lock.npmPackages.keys()].filter((id) => id.slice(0, id.lastIndexOf("@")) === name).length;

  // DENOC-005 (R9): every package.json under node_modules, nested included.
  function installedPackages(nodeModules, found = []) {
    let entries;
    try {
      entries = readdirSync(nodeModules, { withFileTypes: true });
    } catch (error) {
      if (error?.code === "ENOENT") return found;
      throw new Error(`cannot list ${nodeModules}: ${messageOf(error)}`);
    }
    for (const entry of entries) {
      if (entry.name.startsWith(HIDDEN_PREFIX) || !(entry.isDirectory() || entry.isSymbolicLink())) continue;
      const dirs = entry.name.startsWith(SCOPE_PREFIX)
        ? readdirSync(join(nodeModules, entry.name)).map((child) => join(nodeModules, entry.name, child))
        : [join(nodeModules, entry.name)];
      for (const packageDir of dirs) {
        const manifest = join(packageDir, PACKAGE_JSON);
        if (!existsSync(manifest)) continue;
        let parsed;
        try {
          parsed = JSON.parse(readFileSync(manifest, UTF8));
        } catch (error) {
          throw new Error(`cannot read ${manifest}: ${messageOf(error)}`);
        }
        if (typeof parsed.name === "string" && typeof parsed.version === "string") found.push({ name: parsed.name, version: parsed.version });
        installedPackages(join(packageDir, NODE_MODULES_DIR), found);
      }
    }
    return found;
  }

  function verifyInstalled(dir, dependencies, lock) {
    for (const [name, version] of Object.entries(dependencies)) {
      const manifest = join(dir, NODE_MODULES_DIR, name, PACKAGE_JSON);
      let installedVersion;
      try {
        installedVersion = JSON.parse(readFileSync(manifest, UTF8)).version;
      } catch (error) {
        throw new Error(`npm:${name}@${version} from ${lock.path} is not installed in ${dir}: ${messageOf(error)}`);
      }
      if (installedVersion !== version) {
        throw new Error(`npm:${name}: installed version ${installedVersion} does not match ${version}, which ${lock.path} pins`);
      }
    }
    const lockVersions = (name) => [...lock.npmPackages.keys()].filter((id) => id.slice(0, id.lastIndexOf("@")) === name).map((id) => id.slice(id.lastIndexOf("@") + 1));
    const strays = new Set();
    for (const { name, version } of installedPackages(join(dir, NODE_MODULES_DIR))) {
      if (!lock.npmPackages.has(`${name}@${version}`)) strays.add(`${name}@${version} (lock: ${lockVersions(name).join(", ") || "not in the lock"})`);
    }
    if (strays.size > 0) throw new Error(`npm: installed in ${dir} but not in ${lock.path}: ${[...strays].sort().join("; ")}`);
  }

  async function installLockProject(lock) {
    const dir = join(npm.cacheDir ?? cacheDirPath("bun"), LOCK_PROJECT_DIR, npmGraphHash(lock));
    const marker = join(dir, COMPLETE_MARKER);
    if (existsSync(marker)) return dir;
    mkdirSync(dir, { recursive: true });
    await withInstallLockAsync(dir, async () => {
      if (existsSync(marker)) return;
      const { packageJson, multiVersion } = npmProjectFromLock(lock);
      for (const name of multiVersion) log(`npm: ${name} has ${versionCount(lock, name)} versions in ${lock.path}; pinned with nested overrides`);
      writeFileSync(join(dir, "package.json"), `${JSON.stringify(packageJson, null, 2)}\n`);
      writeFileSync(join(dir, ".npmrc"), NPMRC);
      const result = await (npm.run ?? spawnInstallAsync)(process.execPath, [...BUN_INSTALL_ARGS], dir);
      if (result.status !== 0) throw new Error(`bun install for ${lock.path} failed:\n${result.stderr || result.error}`);
      verifyInstalled(dir, packageJson.dependencies, lock);
      writeFileSync(marker, "");
    });
    return dir;
  }

  function lockProject(lock) {
    const hash = npmGraphHash(lock);
    if (!lockProjects.has(hash)) {
      const pending = installLockProject(lock);
      lockProjects.set(hash, pending);
      pending.catch(() => lockProjects.delete(hash));
    }
    return lockProjects.get(hash);
  }

  async function resolveNpm(specifier) {
    const { name, range, subpath } = parsePackageSpecifier(specifier.slice(NPM_PREFIX.length).replace(/^\//, ""));
    const lock = lockCurrent();
    const pin = lock?.npmPins.get(lockKey("npm", name, range));
    let location;
    if (lock && pin !== undefined && lock.npmPackages.size > 0) {
      location = { dir: await lockProject(lock), alias: name };
    } else {
      location = await npm.ensure({ name, range: pin ?? range }, { ignoreScripts: true });
    }
    try {
      return { target: Bun.resolveSync(`${location.alias}${subpath}`, location.dir), module: null };
    } catch (error) {
      throw new TypeError(`cannot resolve ${specifier} in ${location.dir}: ${messageOf(error)}`);
    }
  }

  // --- resolution (D1 table; DENOC-001, 002, 004) -------------------------------------------------------------
  function remoteModule(got) {
    const { finalUrl, mediaType, bytes } = got;
    return {
      id: finalUrl,
      kind: MODULE_KIND.REMOTE,
      url: finalUrl,
      display: finalUrl,
      remote: true,
      mediaType,
      bytes,
      loader: LOADER_BY_MEDIA_TYPE[mediaType],
      lockedSha256: lockCurrent()?.remote.get(finalUrl) ?? null,
    };
  }

  function checkHttpsToHttp(from, url, kind) {
    if (kind !== IMPORT_KIND.DYNAMIC && from.remote && from.url.startsWith("https:") && url.startsWith("http:")) {
      throw new TypeError(`${HTTPS_TO_HTTP_ERROR}\n  Importing: ${url}\n  Imported from: ${from.display}`);
    }
  }

  async function resolveRemote(url, from, kind, signal) {
    checkHttpsToHttp(from, url, kind);
    const got = await fetchRemote(url, signal);
    checkHttpsToHttp(from, got.finalUrl, kind);
    return { target: encodeTarget(REMOTE_SPECIFIER_PREFIX, got.finalUrl), module: remoteModule(got) };
  }

  async function resolveJsr(specifier, signal) {
    const { scope, name, range, subpath } = parseJsrSpecifier(specifier);
    const pkg = `@${scope}/${name}`;
    const version = lockCurrent()?.jsrPins.get(lockKey("jsr", pkg, range)) ?? (await jsrPickVersion(specifier, pkg, range, signal));
    const meta = await jsrVersionMeta(pkg, version, signal);
    const url = `${jsrBase}${pkg}/${version}${resolveExport(meta, pkg, subpath)}`;
    const got = await fetchRemote(url, signal);
    return { target: encodeTarget(REMOTE_SPECIFIER_PREFIX, got.finalUrl), module: remoteModule(got) };
  }

  function resolveLocal(url, from, kind) {
    if (kind !== IMPORT_KIND.DYNAMIC && from.remote) throw new TypeError(`${REMOTE_TO_LOCAL_ERROR}\n  Importing: ${url}\n  Imported from: ${from.display}`);
    const path = normalizePath(fileURLToPath(url));
    if (!existsSync(path) || !statSync(path).isFile()) {
      throw new TypeError(`Module not found "${url}".\n  Imported from: ${from.display}`);
    }
    const kindOfLocal = classifyLocal(path);
    if (kindOfLocal === LOCAL_CLASS.NATIVE) return { target: path, module: null };
    const target = kindOfLocal === LOCAL_CLASS.FILE ? path : encodeTarget(LOCAL_SPECIFIER_PREFIX, path);
    return { target, module: localModule(path, kindOfLocal) };
  }

  /** Resolve `specifier` as written in `from`: import map, then redirects (in the store), then the D1 table. */
  async function resolveSpecifier(specifier, from, kind, signal) {
    const resolved = resolveImport(map, specifier, mapReferrer(from));
    if (resolved === null) return { target: specifier, module: null };
    if (resolved.startsWith("file:")) return resolveLocal(resolved, from, kind);
    if (HTTP_URL.test(resolved)) return resolveRemote(resolved, from, kind, signal);
    if (resolved.startsWith(JSR_PREFIX)) return resolveJsr(resolved, signal);
    if (resolved.startsWith(NPM_PREFIX)) return resolveNpm(resolved);
    return { target: resolved, module: null };
  }

  // DENOC-007 (N3): where an optional dynamic import points when it could not be prepared; it is prepared again
  // when it runs, and fails there, naming its URL.
  function fallbackTarget(specifier, from) {
    try {
      const resolved = resolveImport(map, specifier, mapReferrer(from));
      if (resolved !== null && HTTP_URL.test(resolved)) return encodeTarget(REMOTE_SPECIFIER_PREFIX, resolved);
      if (resolved?.startsWith("file:")) {
        const path = normalizePath(fileURLToPath(resolved));
        return classifyLocal(path) === LOCAL_CLASS.LOCAL ? encodeTarget(LOCAL_SPECIFIER_PREFIX, path) : path;
      }
    } catch (error) {
      log(`cannot compute a fallback target for ${specifier} in ${from.display}: ${messageOf(error)}`);
    }
    return specifier;
  }

  // --- one Bun.build pass per module (D1) -----------------------------------------------------------------------
  function defineFor(module) {
    // DENOC-020 (N2): the NODE_ENV expression stays live, as in Deno.
    const define = { [NODE_ENV_DEFINE]: NODE_ENV_DEFINE };
    if (module.kind === MODULE_KIND.REMOTE || module.kind === MODULE_KIND.LOCAL) {
      const local = module.kind === MODULE_KIND.LOCAL;
      Object.assign(define, {
        "import.meta.url": JSON.stringify(module.url),
        "import.meta.main": "false",
        "import.meta.filename": local ? JSON.stringify(module.id) : "undefined",
        "import.meta.dirname": local ? JSON.stringify(dirname(module.id)) : "undefined",
      });
    }
    return define;
  }

  async function buildPass(module, text, withGlobals, session) {
    const deps = new Map();
    const pending = [];
    let captured = null;
    const source = text + ESM_SUFFIX + (withGlobals ? CJS_GLOBALS_SUFFIX : "");
    const result = await Bun
      .build({
        entrypoints: [ENTRY_SPECIFIER],
        target: "bun",
        format: "esm",
        macros: false, // DENOC-019
        throw: false,
        sourcemap: "inline",
        define: defineFor(module),
        plugins: [
          {
            name: `${PLUGIN_NAME}-pass`,
            setup(build) {
              build.onResolve({ filter: ENTRY_FILTER }, () => ({ path: module.id, namespace: SOURCE_NAMESPACE }));
              build.onLoad({ filter: /.*/, namespace: SOURCE_NAMESPACE }, () => ({ contents: source, loader: module.loader }));
              build.onResolve({ filter: /.*/ }, async (args) => {
                const optional = args.kind === IMPORT_KIND.DYNAMIC;
                try {
                  session.signal?.throwIfAborted();
                  const resolution = await resolveSpecifier(args.path, module, args.kind, session.signal);
                  deps.set(args.path, resolution.target);
                  if (resolution.module) pending.push({ module: resolution.module, optional });
                  return { path: resolution.target, external: true };
                } catch (error) {
                  if (!optional || isAbort(error, session.signal)) {
                    captured ??= error;
                    throw error;
                  }
                  log(`optional dynamic import ${args.path} in ${module.display} was not prepared and will fail when it runs: ${messageOf(error)}`);
                  const target = fallbackTarget(args.path, module);
                  deps.set(args.path, target);
                  return { path: target, external: true };
                }
              });
            },
          },
        ],
      })
      .catch((error) => ({ success: false, logs: [error], outputs: [] }));
    if (!result.success) {
      const message = result.logs.map(messageOf).join("\n");
      return { ok: false, message, error: captured ?? new Error(`cannot build ${module.display}: ${message}`) };
    }
    const contents = fixSourceMap(await result.outputs[0].text(), module.display);
    return { ok: true, contents, deps, pending };
  }

  function sourceText(module) {
    return module.bytes ? new TextDecoder().decode(module.bytes) : readFileSync(module.id, UTF8);
  }

  async function buildSnapshot(module, session) {
    const snapshot = { id: module.id, kind: module.kind, url: module.url, contents: "", deps: new Map(), lockedSha256: module.lockedSha256 ?? null };
    if (module.mediaType === MEDIA_TYPE.JSON) {
      try {
        snapshot.contents = `export default ${JSON.stringify(JSON.parse(sourceText(module)))};\n`;
      } catch (error) {
        throw new TypeError(`cannot load ${module.display}: invalid JSON: ${messageOf(error)}`);
      }
      return { snapshot, pending: [] };
    }
    if (module.mediaType === MEDIA_TYPE.DTS) {
      snapshot.contents = "export {};\n";
      return { snapshot, pending: [] };
    }
    const text = sourceText(module);
    const withGlobals = UMD_PROBE.test(text);
    let outcome = await buildPass(module, text, withGlobals, session);
    // A module that declares its own `exports` or `module` cannot take the CJS globals suffix (R4).
    if (!outcome.ok && withGlobals && REDECLARED_ERROR.test(outcome.message)) outcome = await buildPass(module, text, false, session);
    if (!outcome.ok) throw outcome.error;
    snapshot.contents = outcome.contents;
    snapshot.deps = outcome.deps;
    return { snapshot, pending: outcome.pending };
  }

  // --- sessions (D2) ------------------------------------------------------------------------------------------------
  const newSession = (signal) => ({ signal, snapshots: new Map(), optionalRoots: [] });

  async function processGraph(session, roots, group) {
    const work = [...roots];
    while (work.length > 0) {
      const module = work.pop();
      if (complete.has(module.id) || session.snapshots.has(module.id)) continue;
      session.signal?.throwIfAborted();
      session.snapshots.set(module.id, null);
      group?.ids.push(module.id);
      const { snapshot, pending } = await buildSnapshot(module, session);
      session.snapshots.set(module.id, snapshot);
      for (const dep of pending) (dep.optional ? session.optionalRoots : work).push(dep.module);
    }
  }

  // DENOC-007 (N3): literal dynamic imports are prepared after the required graph; one that fails is dropped
  // with its subgraph and logged, and the session still commits.
  async function processOptional(session) {
    while (session.optionalRoots.length > 0) {
      const root = session.optionalRoots.shift();
      if (complete.has(root.id) || session.snapshots.has(root.id)) continue;
      const group = { ids: [] };
      try {
        await processGraph(session, [root], group);
      } catch (error) {
        if (isAbort(error, session.signal)) throw error;
        for (const id of group.ids) session.snapshots.delete(id);
        log(`optional dynamic import ${root.display} was dropped and will fail when it runs: ${messageOf(error)}`);
      }
    }
  }

  function commit(session) {
    for (const [id, snapshot] of session.snapshots) if (snapshot !== null) complete.set(id, snapshot);
  }

  async function runSession(signal, roots) {
    const session = newSession(signal);
    const resolved = await roots(session);
    if (resolved.module) await processGraph(session, [resolved.module], null);
    await processOptional(session);
    commit(session);
    return resolved;
  }

  function rootFrom(referrer) {
    if (HTTP_URL.test(referrer)) return { id: referrer, url: referrer, display: referrer, remote: true };
    const path = normalizePath(referrer.startsWith("file:") ? fileURLToPath(referrer) : referrer);
    return { id: path, url: pathToFileURL(path).href, display: path, remote: false };
  }

  // --- the runtime plugin (D1, D2 step 5) -------------------------------------------------------------------------------
  const rootForLoad = () => rootFrom(pathToFileURL(join(configDirReal ?? process.cwd(), "cdpk-load")).href);

  async function snapshotFor(id, prepareRoot) {
    const known = complete.get(id);
    if (known !== undefined) return known;
    const resolved = await exclusive(() => runSession(undefined, prepareRoot));
    const snapshot = complete.get(resolved.module?.id ?? id);
    if (snapshot === undefined) throw new Error(`cannot load ${id}: it resolved to nothing the loader can serve`);
    return snapshot;
  }

  const serve = (snapshot) => ({ contents: snapshot.contents, loader: "js" });

  return {
    // DENOC-006: serialized, transactional, abortable.
    prepare(specifier, referrer, { signal } = {}) {
      return exclusive(async () => {
        const from = rootFrom(referrer);
        const resolved = await runSession(signal, () => resolveSpecifier(specifier, from, IMPORT_KIND.STATIC, signal));
        return resolved.target;
      }, signal);
    },
    committed: () => complete,
    install() {
      if (installed) return;
      installed = true;
      Bun.plugin({
        name: PLUGIN_NAME,
        setup(build) {
          build.onResolve({ filter: /^@cdpk-remote\// }, (args) => ({ path: decodeTarget(REMOTE_SPECIFIER_PREFIX, args.path), namespace: REMOTE_NAMESPACE }));
          build.onResolve({ filter: /^@cdpk-local\// }, (args) => ({ path: decodeTarget(LOCAL_SPECIFIER_PREFIX, args.path), namespace: LOCAL_NAMESPACE }));
          build.onLoad({ filter: /.*/, namespace: REMOTE_NAMESPACE }, async (args) =>
            // DENOC-007 (N3): a module with no snapshot (a dropped optional import, or a non-literal import()).
            serve(await snapshotFor(args.path, () => resolveSpecifier(args.path, rootForLoad(), IMPORT_KIND.STATIC, undefined))),
          );
          build.onLoad({ filter: /.*/, namespace: LOCAL_NAMESPACE }, async (args) =>
            serve(await snapshotFor(args.path, async () => ({ target: args.path, module: localModule(args.path, MODULE_KIND.LOCAL) }))),
          );
          if (configDirReal !== null) {
            // DENOC-006, DENOC-007 (N12): the config dir by realpath, outside node_modules.
            const projectFilter = new RegExp(`^${RegExp.escape(`${configDirReal}/`)}(?!(?:.*/)?node_modules/).*${PROJECT_FILE_EXTENSIONS}`);
            build.onLoad({ filter: projectFilter }, async (args) =>
              serve(await snapshotFor(args.path, async () => ({ target: args.path, module: localModule(args.path, MODULE_KIND.FILE) }))),
            );
          }
        },
      });
    },
  };
}
