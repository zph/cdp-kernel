// jsr: specifiers, version choice and exports lookup (DENOC-004, design D4). Pure: no I/O.

export const JSR_URL_ENV = "JSR_URL";
export const JSR_DEFAULT_URL = "https://jsr.io/";
export const JSR_NAME_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;
export const JSR_CHECKSUM_PREFIX = "sha256-";
const JSR_PREFIX = "jsr:";
const SCOPE_MARK = "@";
const RANGE_MARK = "@";
const SEGMENT_SEPARATOR = "/";
const ROOT_EXPORT = ".";
const EXPORT_PREFIX = "./";
const UNRANGED = "*";
const PRERELEASE_IN_RANGE = /\d-[0-9A-Za-z]/;
const PRERELEASE_VERSION_MARK = "-";

/** DENOC-004: `jsr:@scope/name[@range][/subpath]`, also `jsr:/@scope/...`. */
export function parseJsrSpecifier(spec) {
  const fail = (why) => new TypeError(`invalid jsr specifier "${spec}": ${why}`);
  if (!spec.startsWith(JSR_PREFIX)) throw fail("must start with jsr:");
  let body = spec.slice(JSR_PREFIX.length);
  if (body.startsWith(SEGMENT_SEPARATOR)) body = body.slice(1);
  if (!body.startsWith(SCOPE_MARK)) throw fail("expected @scope/name");
  const segments = body.slice(1).split(SEGMENT_SEPARATOR);
  const [scope, nameAndRange, ...rest] = segments;
  if (nameAndRange === undefined) throw fail("expected @scope/name");
  if (!JSR_NAME_PATTERN.test(scope)) throw fail(`scope "${scope}" is not a valid jsr scope`);
  const rangeAt = nameAndRange.indexOf(RANGE_MARK);
  const name = rangeAt === -1 ? nameAndRange : nameAndRange.slice(0, rangeAt);
  const range = rangeAt === -1 ? null : nameAndRange.slice(rangeAt + 1);
  if (!JSR_NAME_PATTERN.test(name)) throw fail(`name "${name}" is not a valid jsr package name`);
  if (range === "") throw fail("empty version range");
  return { scope, name, range, subpath: rest.join(SEGMENT_SEPARATOR) };
}

function rangeNamesPrerelease(range) {
  return PRERELEASE_IN_RANGE.test(range);
}

/** DENOC-004: the highest non-yanked version satisfying range, or null. semver is injected (Bun.semver under Bun). */
export function pickVersion(meta, range, semver) {
  const all = range === null || range === UNRANGED;
  const allowPrerelease = !all && rangeNamesPrerelease(range);
  let best = null;
  for (const [version, info] of Object.entries(meta.versions ?? {})) {
    if (info?.yanked === true) continue;
    if (version.includes(PRERELEASE_VERSION_MARK) && !allowPrerelease) continue;
    if (!all && !semver.satisfies(version, range)) continue;
    if (best === null || semver.order(version, best) > 0) best = version;
  }
  return best;
}

function exportKey(subpath) {
  let rest = subpath;
  if (rest.startsWith(EXPORT_PREFIX)) rest = rest.slice(EXPORT_PREFIX.length);
  else if (rest === ROOT_EXPORT) rest = "";
  else if (rest.startsWith(SEGMENT_SEPARATOR)) rest = rest.slice(1);
  return rest === "" ? ROOT_EXPORT : EXPORT_PREFIX + rest;
}

/** DENOC-004: the module path ("/dir/file.ts", as in the version manifest) for pkg's subpath. */
export function resolveExport(versionMeta, pkg, subpath) {
  const key = exportKey(subpath);
  const exportsField = versionMeta.exports;
  const table = typeof exportsField === "string" ? { [ROOT_EXPORT]: exportsField } : exportsField;
  const target = table?.[key];
  if (typeof target !== "string") {
    const known = table ? Object.keys(table).join(", ") : "(none)";
    throw new TypeError(`package ${pkg} has no export "${key}" (exports: ${known})`);
  }
  const path = target.startsWith(EXPORT_PREFIX) ? target.slice(1) : target;
  return path.startsWith(SEGMENT_SEPARATOR) ? path : SEGMENT_SEPARATOR + path;
}
