#!/usr/bin/env node
// Lists, for each requirement id in the spec, the tests that name it.
// Usage: spec-coverage.mjs [--spec FILE] [GLOB...]; exits 1 when an id has no test.
import { globSync, readFileSync } from "node:fs";
import process from "node:process";

const DEFAULT_SPEC = "docs/specs/bun-kernel-robustness-requirements.md";
const DEFAULT_GLOBS = ["test/**/*.test.ts", "test/e2e_robust/**/*.py", "test/e2e_deno/**/*.py", "test/e2e_deno_online/**/*.py"];
const SPEC_ID = /^- (([A-Z]+)-\d{3}):/gm;
const TS_TEST = /(?<![.\w])(?:test|it)(\.\w+)?\(\s*(["'`])((?:\\.|(?!\2).)*)\2/g;
const TS_NOT_RUN_OPTION = /\b(?:skip|todo)\s*:\s*true\b/;
const TS_NOT_RUN_MODIFIERS = new Set([".skip", ".todo"]);
const PY_TEST = /^([ \t]*)(?:async\s+)?def (test_\w+)/gm;
const PY_SKIP_MARKER = /^\s*@pytest\.mark\.skip(?!if)\b/;
const EXIT_MISSING = 1;
const EXIT_USAGE = 2;

export function parseSpecIds(text) {
  return [...text.matchAll(SPEC_ID)].map((m) => m[1]);
}

/** The one id prefix a spec uses (e.g. "DENOC"), or null for a spec with no ids. */
export function specPrefix(ids) {
  const prefixes = new Set(ids.map((id) => id.slice(0, id.lastIndexOf("-"))));
  if (prefixes.size > 1) {
    const byPrefix = [...prefixes].map((p) => `${p}: ${ids.filter((id) => id.startsWith(`${p}-`)).join(", ")}`);
    throw new Error(`spec mixes id prefixes (${byPrefix.join("; ")})`);
  }
  return prefixes.values().next().value ?? null;
}

/** Index just past the paren that closes the one at `open`, skipping strings and comments. */
function closingParen(text, open) {
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    const c = text[i];
    if (c === "'" || c === '"' || c === "`") {
      for (i++; i < text.length && text[i] !== c; i++) if (text[i] === "\\") i++;
    } else if (c === "/" && text[i + 1] === "/") {
      i = text.indexOf("\n", i);
      if (i < 0) return text.length;
    } else if (c === "/" && text[i + 1] === "*") {
      i = text.indexOf("*/", i + 2);
      if (i < 0) return text.length;
      i++;
    } else if (c === "(") depth++;
    else if (c === ")" && --depth === 0) return i + 1;
  }
  return text.length;
}

function tsTests(text) {
  const tests = [];
  for (const m of text.matchAll(TS_TEST)) {
    const open = text.indexOf("(", m.index);
    const end = closingParen(text, open);
    const skipped = TS_NOT_RUN_MODIFIERS.has(m[1] ?? "") || TS_NOT_RUN_OPTION.test(text.slice(open, end));
    if (!skipped) tests.push({ start: m.index, end, name: m[3] });
  }
  return tests;
}

function pyTests(text) {
  const lines = text.split("\n");
  const offsets = [];
  let at = 0;
  for (const line of lines) {
    offsets.push(at);
    at += line.length + 1;
  }
  const indentOf = (line) => line.length - line.trimStart().length;
  const tests = [];
  for (const m of text.matchAll(PY_TEST)) {
    const first = offsets.findLastIndex((o) => o <= m.index);
    let last = first + 1;
    while (last < lines.length && (lines[last].trim() === "" || indentOf(lines[last]) > m[1].length)) last++;
    let marker = first - 1;
    while (marker >= 0 && lines[marker].trimStart().startsWith("@")) {
      if (PY_SKIP_MARKER.test(lines[marker])) break;
      marker--;
    }
    if (marker >= 0 && PY_SKIP_MARKER.test(lines[marker]) && lines[marker].trimStart().startsWith("@")) continue;
    tests.push({ start: m.index, end: offsets[last] ?? text.length, name: m[2] });
  }
  return tests;
}

/** Map of id -> sorted unique "file: test name" credits. */
export function collectCredits(files, prefix) {
  // Python test names can't contain "-", so test_BUNK_037_x names BUNK-037 too. Whole ids only: BUNK-0370 is not BUNK-037.
  const anyId = new RegExp(`(?<![A-Za-z0-9])${prefix}[-_](\\d{3})(?!\\d)`, "g");
  const credits = new Map();
  for (const path of files) {
    const text = readFileSync(path, "utf8");
    const tests = path.endsWith(".py") ? pyTests(text) : tsTests(text);
    for (const m of text.matchAll(anyId)) {
      const enclosing = tests.filter((t) => t.start <= m.index && m.index < t.end).at(-1);
      if (!enclosing) continue;
      const id = `${prefix}-${m[1]}`;
      const set = credits.get(id) ?? new Set();
      set.add(`${path}: ${enclosing.name}`);
      credits.set(id, set);
    }
  }
  return credits;
}

export function report(ids, credits) {
  const lines = [];
  let missing = 0;
  for (const id of ids) {
    const tests = [...(credits.get(id) ?? [])].sort();
    if (tests.length === 0) missing++;
    lines.push(`${id} -> ${tests.length === 0 ? "MISSING" : tests.join("; ")}`);
  }
  return { lines, missing };
}

function main(argv) {
  let spec = DEFAULT_SPEC;
  const globs = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--spec") {
      spec = argv[++i];
      if (spec === undefined) {
        console.error("--spec needs a file");
        return EXIT_USAGE;
      }
    } else globs.push(argv[i]);
  }
  const ids = parseSpecIds(readFileSync(spec, "utf8"));
  let prefix;
  try {
    prefix = specPrefix(ids);
  } catch (err) {
    console.error(`${spec}: ${err.message}`);
    return EXIT_USAGE;
  }
  const files = [...new Set((globs.length ? globs : DEFAULT_GLOBS).flatMap((g) => globSync(g)))].sort();
  const { lines, missing } = report(ids, collectCredits(files, prefix ?? "NONE"));
  console.log(lines.join("\n"));
  console.log(`${prefix ? `${prefix}: ` : ""}${ids.length - missing}/${ids.length} ids covered`);
  return missing > 0 ? EXIT_MISSING : 0;
}

if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith("spec-coverage.mjs")) {
  process.exitCode = main(process.argv.slice(2));
}
