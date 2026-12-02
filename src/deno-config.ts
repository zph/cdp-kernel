// A notebook's Deno project config, for Deno targets.
//
// `deno jupyter` honours the project's deno.json: its import map,
// nodeModulesDir and JSX/decorator compilerOptions. Here those come from two
// places: the target runtime gets `--config <path>` (import map, npm
// resolution), and the host's cell transformer gets the compiler options,
// because cells are transpiled by esbuild in the host, not by Deno.

import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { CellTransformOptions, JsxOptions } from "./transform.ts";
import { isTrustedCandidate, trustedAncestors } from "../runtime/node-hooks.mjs";

export type { CellTransformOptions, JsxOptions };

/** Deno looks for these, in this order, in each directory. */
export const DENO_CONFIG_NAMES = ["deno.json", "deno.jsonc"] as const;

/** The nearest deno.json(c) at or above `startDir`, as Deno resolves it. */
export function findDenoConfig(startDir: string): string | null {
  // AUDITFIX-002, AUDITFIX-003, AUDITFIX-020: only from trusted directories.
  const trusted = trustedAncestors(startDir);
  for (const dir of trusted) {
    for (const name of DENO_CONFIG_NAMES) {
      const candidate = join(dir, name);
      if (existsSync(candidate)) return isTrustedCandidate(candidate) ? candidate : null;
    }
  }
  return null;
}

/**
 * Parses JSON with comments and trailing commas (deno.jsonc). Comments and
 * trailing commas are removed outside strings, then the rest goes to
 * JSON.parse, so errors are JSON.parse's SyntaxErrors.
 */
export function parseJsonc(text: string): unknown {
  let out = "";
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (ch === '"') {
      const start = i++;
      while (i < text.length && text[i] !== '"') i += text[i] === "\\" ? 2 : 1;
      out += text.slice(start, ++i);
    } else if (ch === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i++;
    } else if (ch === "/" && text[i + 1] === "*") {
      const end = text.indexOf("*/", i + 2);
      i = end === -1 ? text.length : end + 2;
    } else {
      out += ch;
      i++;
    }
  }
  return JSON.parse(stripTrailingCommas(out));
}

/** Drops commas that only whitespace separates from a closing } or ]. */
function stripTrailingCommas(json: string): string {
  // Walks strings intact for the same reason as above: a string can
  // legitimately contain ",}".
  let out = "";
  for (let i = 0; i < json.length; i++) {
    const ch = json[i];
    if (ch === '"') {
      const start = i++;
      while (i < json.length && json[i] !== '"') i += json[i] === "\\" ? 2 : 1;
      out += json.slice(start, i + 1);
      continue;
    }
    if (ch === ",") {
      let j = i + 1;
      while (j < json.length && /\s/.test(json[j])) j++;
      if (json[j] === "}" || json[j] === "]") continue;
    }
    out += ch;
  }
  return out;
}

function stringField(obj: Record<string, unknown>, key: string): string | undefined {
  const value = obj[key];
  return typeof value === "string" ? value : undefined;
}

/** Maps a deno.json's compilerOptions onto the cell transformer's options. */
export function transformOptionsFromConfig(config: unknown): CellTransformOptions {
  if (typeof config !== "object" || config === null) return {};
  const compilerOptions = (config as Record<string, unknown>).compilerOptions;
  if (typeof compilerOptions !== "object" || compilerOptions === null) return {};
  const opts = compilerOptions as Record<string, unknown>;
  const result: CellTransformOptions = {};

  const jsx = stringField(opts, "jsx");
  if (jsx === "react-jsx" || jsx === "react-jsxdev" || jsx === "precompile") {
    // precompile is Deno's server-side optimisation of the automatic
    // runtime; for a notebook cell the automatic runtime is equivalent.
    const importSource = stringField(opts, "jsxImportSource");
    result.jsx = { mode: "automatic", development: jsx === "react-jsxdev" };
    if (importSource !== undefined) result.jsx.importSource = importSource;
  } else if (jsx === "react") {
    const factory = stringField(opts, "jsxFactory");
    const fragment = stringField(opts, "jsxFragmentFactory");
    const classic: JsxOptions = { mode: "classic" };
    if (factory !== undefined) classic.factory = factory;
    if (fragment !== undefined) classic.fragment = fragment;
    result.jsx = classic;
  }
  if (opts.experimentalDecorators === true) result.experimentalDecorators = true;
  return result;
}

export interface DenoProject {
  configPath: string;
  transform: CellTransformOptions;
}

/** The Deno project a notebook directory belongs to, if any. */
export function loadDenoProject(notebookDir: string): DenoProject | null {
  const configPath = findDenoConfig(notebookDir);
  if (configPath === null) return null;
  let config: unknown;
  try {
    config = parseJsonc(readFileSync(configPath, "utf8"));
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    throw new Error(`cannot read Deno config ${configPath}: ${reason}`);
  }
  return { configPath, transform: transformOptionsFromConfig(config) };
}

/** Why a config that exists was rejected. */
export const DENO_CONFIG_REJECTION = {
  unreadable: "unreadable",
  untrusted: "untrusted",
} as const;
export type DenoConfigRejection = (typeof DENO_CONFIG_REJECTION)[keyof typeof DENO_CONFIG_REJECTION];

export const DENO_CONFIG_STATE = {
  none: "none",
  usable: "usable",
  rejected: "rejected",
} as const;

/**
 * DENOC-003: what a notebook directory's project config is. `rejected` means a deno.json(c) exists at `path`
 * (the nearest one, found without the trust check) but cannot be used, and `reason` says why.
 */
export type DenoConfigStatus =
  | { state: typeof DENO_CONFIG_STATE.none }
  | { state: typeof DENO_CONFIG_STATE.usable; project: DenoProject }
  | { state: typeof DENO_CONFIG_STATE.rejected; path: string; reason: string; cause: DenoConfigRejection };

/** The nearest deno.json(c) at or above `startDir`, with no trust check. */
function nearestConfigIgnoringTrust(startDir: string): string | null {
  for (let at = resolve(startDir);; at = dirname(at)) {
    for (const name of DENO_CONFIG_NAMES) {
      const candidate = join(at, name);
      if (existsSync(candidate)) return candidate;
    }
    if (dirname(at) === at) return null;
  }
}

/** DENOC-003: like loadDenoProject, but a config that is there and unusable is reported, not hidden or thrown. */
export function denoConfigStatus(notebookDir: string): DenoConfigStatus {
  const nearest = nearestConfigIgnoringTrust(notebookDir);
  if (nearest === null) return { state: DENO_CONFIG_STATE.none };
  if (findDenoConfig(notebookDir) !== nearest) {
    return {
      state: DENO_CONFIG_STATE.rejected,
      path: nearest,
      cause: DENO_CONFIG_REJECTION.untrusted,
      reason: "it is in a directory that is not owned by this user or root, or is writable by group or other",
    };
  }
  try {
    const config = parseJsonc(readFileSync(nearest, "utf8"));
    return { state: DENO_CONFIG_STATE.usable, project: { configPath: nearest, transform: transformOptionsFromConfig(config) } };
  } catch (err) {
    return {
      state: DENO_CONFIG_STATE.rejected,
      path: nearest,
      cause: DENO_CONFIG_REJECTION.unreadable,
      reason: err instanceof Error ? err.message : String(err),
    };
  }
}
