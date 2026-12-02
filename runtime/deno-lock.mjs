// Deno lockfile (v2-v5) normalized to one shape, plus the npm graph helpers (DENOC-003, 004, 005; design D5, 4.3, N7).
// Pure: no I/O.
import { createHash } from "node:crypto";

export const SUPPORTED_LOCK_VERSIONS = ["2", "3", "4", "5"];
export const UNRANGED = "*";
export const SCHEME = Object.freeze({ JSR: "jsr", NPM: "npm" });
const PEER_SUFFIX_SEPARATOR = "_";
const VERSION_SEPARATOR = "@";
const CONFLICT_MARKER = /^(?:<{7}|={7}|>{7})(?:\s|$)/m;
const LOCK_ERROR_PREFIX = "cannot use lockfile";
const PINS_BY_SCHEME = Object.freeze({ [SCHEME.JSR]: "jsrPins", [SCHEME.NPM]: "npmPins" });

function lockError(path, reason) {
  return new Error(`${LOCK_ERROR_PREFIX} ${path}: ${reason}`);
}

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** DENOC-004: `jsr:@scope/name@range` / `npm:name@range`, a missing range written `*`. */
export function lockKey(scheme, name, range) {
  return `${scheme}:${name}${VERSION_SEPARATOR}${range ?? UNRANGED}`;
}

/** Splits "name@rest" (scoped names keep their leading @); rest is null when there is no version part. */
function splitNameAndRest(text) {
  const at = text.indexOf(VERSION_SEPARATOR, 1);
  if (at === -1) return { name: text, rest: null };
  return { name: text.slice(0, at), rest: text.slice(at + 1) };
}

/** DENOC-005: a version with a peer suffix (X.Y.Z_react@N) -> X.Y.Z. */
function stripPeerSuffix(version) {
  const cut = version.indexOf(PEER_SUFFIX_SEPARATOR);
  return cut === -1 ? version : version.slice(0, cut);
}

function stripScheme(text, scheme) {
  const prefix = `${scheme}:`;
  return text.startsWith(prefix) ? text.slice(prefix.length) : null;
}

/** One `specifiers` entry (any version) to `[lockKey, pinnedVersion]`, or null for other schemes. */
function normalizeSpecifier(key, value, scheme) {
  const keyBody = stripScheme(key, scheme);
  if (keyBody === null) return null;
  const { name, rest: range } = splitNameAndRest(keyBody);
  const valueBody = stripScheme(value, scheme);
  // v3 values are "jsr:name@1.2.3" / "npm:name@1.2.3_peer"; v4/v5 values are the bare version.
  let version = value;
  if (valueBody !== null) {
    const parsed = splitNameAndRest(valueBody);
    version = parsed.rest ?? valueBody;
  }
  if (scheme === SCHEME.NPM) version = stripPeerSuffix(version);
  return [lockKey(scheme, name, range), version];
}

function readSpecifiers(table, path) {
  if (!isObject(table)) throw lockError(path, "specifiers must be an object");
  const result = { jsrPins: new Map(), npmPins: new Map() };
  for (const [key, value] of Object.entries(table)) {
    if (typeof value !== "string") throw lockError(path, `specifier ${key} must map to a string`);
    for (const scheme of Object.values(SCHEME)) {
      const entry = normalizeSpecifier(key, value, scheme);
      if (entry) result[PINS_BY_SCHEME[scheme]].set(entry[0], entry[1]);
    }
  }
  return result;
}

function readStringMap(table, path, what) {
  if (table === undefined) return new Map();
  if (!isObject(table)) throw lockError(path, `${what} must be an object`);
  const out = new Map();
  for (const [key, value] of Object.entries(table)) {
    if (typeof value !== "string") throw lockError(path, `${what} ${key} must be a string`);
    out.set(key, value);
  }
  return out;
}

function readJsrIntegrity(table, path) {
  const out = new Map();
  if (table === undefined) return out;
  if (!isObject(table)) throw lockError(path, "jsr must be an object");
  for (const [key, entry] of Object.entries(table)) {
    if (isObject(entry) && typeof entry.integrity === "string") out.set(key, entry.integrity);
  }
  return out;
}

/** DENOC-005: name@X.Y.Z_peer -> {name, version: X.Y.Z}. */
function parsePackageKey(key) {
  const { name, rest } = splitNameAndRest(key);
  return { name, version: rest === null ? null : stripPeerSuffix(rest) };
}

function readNpmPackages(table, path) {
  const packages = new Map();
  if (table === undefined) return packages;
  if (!isObject(table)) throw lockError(path, "npm must be an object");
  const versionsByName = new Map();
  for (const key of Object.keys(table)) {
    const { name, version } = parsePackageKey(key);
    if (version === null) throw lockError(path, `npm package key ${key} has no version`);
    if (!versionsByName.has(name)) versionsByName.set(name, new Set());
    versionsByName.get(name).add(version);
  }
  for (const [key, entry] of Object.entries(table)) {
    const { name, version } = parsePackageKey(key);
    const id = `${name}${VERSION_SEPARATOR}${version}`;
    if (!packages.has(id)) packages.set(id, { dependencies: new Map() });
    const target = packages.get(id).dependencies;
    const deps = isObject(entry) ? entry.dependencies : undefined;
    if (Array.isArray(deps)) {
      // v4/v5: "dep" (single version in the lock) or "dep@version[_peer]".
      for (const dep of deps) {
        const parsed = parsePackageKey(String(dep));
        const resolved = parsed.version ?? [...(versionsByName.get(parsed.name) ?? [])][0];
        if (resolved !== undefined) target.set(parsed.name, resolved);
      }
    } else if (isObject(deps)) {
      // v3: {depName: "name@version[_peer]"}.
      for (const [depName, ref] of Object.entries(deps)) {
        const parsed = parsePackageKey(String(ref));
        if (parsed.version !== null) target.set(depName, parsed.version);
      }
    }
  }
  return packages;
}

/** DENOC-003: parse deno.lock text of version 2, 3, 4 or 5; anything else throws, naming the lockfile. */
export function parseDenoLock(text, path, stat) {
  let json;
  try {
    json = JSON.parse(text);
  } catch (err) {
    // DENOC-003: a lockfile left with merge-conflict markers is named as such, not just as bad JSON.
    if (CONFLICT_MARKER.test(text)) throw lockError(path, `unresolved merge conflict markers (${err.message})`);
    throw lockError(path, `not valid JSON (${err.message})`);
  }
  if (!isObject(json)) throw lockError(path, "not a JSON object");
  const version = String(json.version);
  if (!SUPPORTED_LOCK_VERSIONS.includes(version)) {
    throw lockError(path, `unsupported lockfile version ${json.version === undefined ? "(none)" : JSON.stringify(json.version)}`);
  }
  // v3 nests everything under `packages`; v4/v5 are flat.
  const packages = version === "3" ? (json.packages ?? {}) : json;
  if (!isObject(packages)) throw lockError(path, "packages must be an object");
  const pins = version === "2" ? { jsrPins: new Map(), npmPins: new Map() } : readSpecifiers(packages.specifiers ?? {}, path);
  return {
    path,
    mtimeMs: stat.mtimeMs,
    size: stat.size,
    version,
    remote: readStringMap(json.remote, path, "remote"),
    redirects: readStringMap(json.redirects, path, "redirects"),
    jsrIntegrity: version === "2" ? new Map() : readJsrIntegrity(packages.jsr, path),
    jsrPins: pins.jsrPins,
    npmPins: pins.npmPins,
    npmPackages: version === "2" ? new Map() : readNpmPackages(packages.npm, path),
  };
}

function versionsByPackageName(lock) {
  const byName = new Map();
  for (const id of lock.npmPackages.keys()) {
    const { name, version } = parsePackageKey(id);
    if (!byName.has(name)) byName.set(name, new Set());
    byName.get(name).add(version);
  }
  return byName;
}

const OVERRIDE_SELF_KEY = ".";

/**
 * DENOC-005 (N7): the package.json a per-lock project installs from. Names the lock holds once get a top-level
 * override; for a name held at several versions every dependent P gets a nested override `{X: v}` (probed on Bun
 * 1.4.5: `{".": ver, X: v}` pins P and its child together, a nested-only object leaves P's own range alone).
 * `multiVersion` lists the multi-version names; `unexpressible` lists "P -> X" where several versions of P need
 * different versions of X, which Bun's name-keyed overrides cannot say.
 */
export function npmProjectFromLock(lock) {
  const dependencies = {};
  for (const [key, version] of [...lock.npmPins].sort(([a], [b]) => byText(a, b))) {
    const { name } = splitNameAndRest(stripScheme(key, SCHEME.NPM));
    if (!(name in dependencies)) dependencies[name] = version;
  }
  const overrides = {};
  const multiVersion = [];
  const versionsByName = versionsByPackageName(lock);
  for (const [name, versions] of [...versionsByName].sort(([a], [b]) => byText(a, b))) {
    if (versions.size === 1) overrides[name] = [...versions][0];
    else multiVersion.push(name);
  }
  const nested = new Map();
  const unexpressible = new Set();
  for (const [id, { dependencies: deps }] of [...lock.npmPackages].sort(([a], [b]) => byText(a, b))) {
    const parent = parsePackageKey(id).name;
    for (const [child, version] of [...deps].sort(([a], [b]) => byText(a, b))) {
      if (!multiVersion.includes(child)) continue;
      if (!nested.has(parent)) nested.set(parent, {});
      const entry = nested.get(parent);
      if (child in entry && entry[child] !== version) unexpressible.add(`${parent} -> ${child}`);
      else entry[child] = version;
    }
  }
  for (const [parent, children] of nested) {
    const own = overrides[parent];
    overrides[parent] = typeof own === "string" ? { [OVERRIDE_SELF_KEY]: own, ...children } : { ...children };
  }
  return { packageJson: { private: true, dependencies, overrides }, multiVersion, unexpressible: [...unexpressible].sort(byText) };
}

function byText(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** DENOC-005: sha256 hex of a canonical (sorted) JSON of the npm pins and package graph. */
export function npmGraphHash(lock) {
  const canonical = {
    pins: [...lock.npmPins].sort(([a], [b]) => byText(a, b)),
    packages: [...lock.npmPackages]
      .sort(([a], [b]) => byText(a, b))
      .map(([id, { dependencies }]) => [id, [...dependencies].sort(([a], [b]) => byText(a, b))]),
  };
  return createHash("sha256").update(JSON.stringify(canonical)).digest("hex");
}
