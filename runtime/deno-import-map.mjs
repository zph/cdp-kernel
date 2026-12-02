// Deno import maps: the WICG algorithm plus Deno's jsr:/npm: key expansion (DENOC-001, design D3).
// Pure: no I/O.

const SLASH = "/";
const NON_SLASH_EXPANDED_SCHEMES = ["jsr:", "npm:"];
const SPECIAL_SCHEMES = ["http:", "https:", "file:"];
const RELATIVE_PREFIXES = ["/", "./", "../"];
const SCHEME_PATTERN = /^[a-z][a-z0-9+.-]*:/i;
const NORMALIZED_SLASH_FORMS = [
  ["jsr:/", "jsr:"],
  ["npm:/", "npm:"],
];

function hasRelativePrefix(text) {
  return RELATIVE_PREFIXES.some((prefix) => text.startsWith(prefix));
}

function isSpecialUrl(text) {
  return SPECIAL_SCHEMES.some((scheme) => text.startsWith(scheme));
}

/** A URL string for URL-like text (relative to base, or absolute), else null. */
function toUrlLike(text, base) {
  if (hasRelativePrefix(text)) {
    try {
      return new URL(text, base).href;
    } catch {
      return null;
    }
  }
  if (!SCHEME_PATTERN.test(text)) return null;
  if (!isSpecialUrl(text.toLowerCase())) return text;
  try {
    return new URL(text).href;
  } catch {
    return null;
  }
}

function normalizeResult(url) {
  for (const [from, to] of NORMALIZED_SLASH_FORMS) {
    if (url.startsWith(from)) return to + url.slice(from.length);
  }
  return url;
}

function byKeyDescending(a, b) {
  if (a.key.length !== b.key.length) return b.key.length - a.key.length;
  return a.key < b.key ? 1 : a.key > b.key ? -1 : 0;
}

function parseEntries(table, base, where) {
  if (table === null || typeof table !== "object" || Array.isArray(table)) {
    throw new TypeError(`import map ${where} must be an object`);
  }
  const entries = [];
  for (const [rawKey, rawValue] of Object.entries(table)) {
    if (rawKey === "") throw new TypeError(`import map ${where} has an empty key`);
    if (typeof rawValue !== "string") {
      throw new TypeError(`import map ${where} key "${rawKey}" must map to a string`);
    }
    const key = toUrlLike(rawKey, base) ?? rawKey;
    const address = toUrlLike(rawValue, base);
    if (address === null) {
      throw new TypeError(`import map ${where} key "${rawKey}": invalid address "${rawValue}"`);
    }
    if (key.endsWith(SLASH) && !address.endsWith(SLASH)) {
      throw new TypeError(`import map ${where} key "${rawKey}" ends with / but its address "${rawValue}" does not`);
    }
    entries.push({ key, address });
    // DENOC-001: Deno expands a non-slash key mapped to jsr:/npm: into key/ -> address/.
    if (!key.endsWith(SLASH) && !address.endsWith(SLASH) && NON_SLASH_EXPANDED_SCHEMES.some((s) => address.startsWith(s))) {
      entries.push({ key: key + SLASH, address: address + SLASH });
    }
  }
  return entries.sort(byKeyDescending);
}

/** DENOC-001: parse a deno.json/import map object found at configUrl. */
export function parseImportMap(json, configUrl) {
  if (json === null || typeof json !== "object" || Array.isArray(json)) {
    throw new TypeError("import map must be an object");
  }
  const imports = parseEntries(json.imports ?? {}, configUrl, "imports");
  const rawScopes = json.scopes ?? {};
  if (rawScopes === null || typeof rawScopes !== "object" || Array.isArray(rawScopes)) {
    throw new TypeError("import map scopes must be an object");
  }
  const scopes = Object.entries(rawScopes).map(([rawScope, table]) => {
    const scope = toUrlLike(rawScope, configUrl);
    if (scope === null) throw new TypeError(`import map scope "${rawScope}" is not a URL`);
    return { key: scope, imports: parseEntries(table, configUrl, `scopes["${rawScope}"]`) };
  });
  scopes.sort(byKeyDescending);
  return { imports, scopes: scopes.map(({ key, imports: entries }) => ({ scope: key, imports: entries })) };
}

function matchEntries(entries, normalized, asUrl) {
  for (const { key, address } of entries) {
    if (key === normalized) return address;
    if (key.endsWith(SLASH) && normalized.startsWith(key) && (asUrl === null || isSpecialUrl(asUrl))) {
      const rest = normalized.slice(key.length);
      if (isSpecialUrl(address)) return new URL(rest, address).href;
      return address + rest;
    }
  }
  return undefined;
}

function scopeApplies(scope, referrer) {
  return scope === referrer || (scope.endsWith(SLASH) && referrer.startsWith(scope));
}

/** DENOC-001: the mapped target, the specifier as a URL when it is URL-like and unmapped, else null. */
export function resolveImport(map, specifier, referrer) {
  const asUrl = toUrlLike(specifier, referrer);
  const normalized = asUrl ?? specifier;
  for (const { scope, imports } of map.scopes) {
    if (!scopeApplies(scope, referrer)) continue;
    const hit = matchEntries(imports, normalized, asUrl);
    if (hit !== undefined) return normalizeResult(hit);
  }
  const hit = matchEntries(map.imports, normalized, asUrl);
  if (hit !== undefined) return normalizeResult(hit);
  return asUrl === null ? null : normalizeResult(asUrl);
}
