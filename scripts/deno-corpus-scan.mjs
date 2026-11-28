// DENOC-016: a read-only static scan of a runbook corpus. It lists every Deno member, import scheme, global,
// `import.meta` member and dax member the corpus uses that the Bun kernel does not support.
//
//   bun --no-install --no-env-file --no-macros scripts/deno-corpus-scan.mjs <dir> [--json <out>]
//
// DENOC-019: nothing from the corpus is evaluated. Corpus text is only parsed (JSON, acorn) and transpiled
// with macros disabled; helper modules are reached through the project's deno.json import map and relative
// resolution (no network), never loaded. This file has no dynamic module loading at all.
//
// Exit status: 0 nothing unsupported, 1 at least one finding, 2 usage or I/O error.
//
// Decisions the design leaves open:
//  - JS is scanned through its AST (acorn) rather than by regex, so strings and comments never match.
//  - `typeof Deno` and `typeof <global>` are feature tests, not uses.
//  - dax: every reference to an identifier named `$` is treated as dax. Members are named `$.<member>`, the
//    template tag `` $` ``, and one method chained directly on a template or on a `$.path(...)` /
//    `$.progress(...)` call, as `` $`.<method> `` and `$.path().<method>` / `$.progress().<method>`.
//  - A helper module's line numbers are those of its transpiled JavaScript (a cell is located by cell number).

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, extname, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parse } from "acorn";
import { transformSync } from "esbuild";
import { ancestor, simple } from "acorn-walk";
import { DENO_KERNEL_NAME, findNotebooks, cellSource, isKnownBuiltin } from "./deno-corpus-discovery.mjs";
import { cellImportSpecifiers, loadTypeStripper } from "../src/transform.ts";
import { parseJsonc } from "../src/deno-config.ts";
import { parseImportMap, resolveImport } from "../runtime/deno-import-map.mjs";
import { DENO_MEMBERS, DENO_ONLY_GLOBALS, IMPLEMENTED_MEMBERS } from "../runtime/deno-members.mjs";

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const DAX_CASES_PATH = resolve(SCRIPT_DIR, "../test/e2e_deno_online/dax-cases.json");

const EXIT = Object.freeze({ OK: 0, FINDINGS: 1, ERROR: 2 });
const CONFIG_NAMES = ["deno.json", "deno.jsonc"];
const MODULE_LOADERS = Object.freeze({
  ".ts": "ts", ".mts": "ts", ".cts": "ts", ".js": "ts", ".mjs": "ts", ".cjs": "ts", ".tsx": "tsx", ".jsx": "tsx",
});

export const SUPPORTED_SCHEMES = Object.freeze(["https", "http", "jsr", "npm", "node", "file"]);
export const SUPPORTED_GLOBALS = Object.freeze(["confirm", "prompt"]);
export const SUPPORTED_IMPORT_META = Object.freeze(["url", "main", "dirname", "filename"]);

const DENO_GLOBAL = "Deno";
const EXTRA_SCANNED_GLOBALS = Object.freeze(["confirm", "prompt", "alert", "localStorage"]);
const SCANNED_GLOBALS = new Set([...DENO_ONLY_GLOBALS.filter((name) => name !== DENO_GLOBAL), ...EXTRA_SCANNED_GLOBALS]);
const GLOBAL_OBJECTS = new Set(["globalThis", "window", "self", "global"]);
const DAX_IDENTIFIER = "$";
const DAX_TEMPLATE = "$`";
const DAX_CHAINED_CALLS = new Set(["path", "progress"]);

const KIND = Object.freeze({
  DENO_MEMBER: "deno-member",
  INDIRECT_DENO: "indirect-deno",
  GLOBAL: "global",
  IMPORT_META: "import-meta",
  SCHEME: "scheme",
  UNRESOLVED: "unresolved-specifier",
  BUILTIN: "unsupported-builtin",
  DAX_MEMBER: "dax-member",
  INDIRECT_DAX: "indirect-dax",
  MAGIC: "magic",
  MACRO: "macro-import",
  ASSERT: "import-assertion",
  SYNTAX: "unparseable",
  MISSING: "missing-module",
  CONFIG: "config-error",
});

// Corpus defects fail the same way on the oracle Deno 2.1.10, so they are listed but do not fail the scan.
const FINDING_CLASS = Object.freeze({ UNSUPPORTED: "unsupported", CORPUS_DEFECT: "corpusDefect" });
const CORPUS_DEFECT_KINDS = new Set([KIND.ASSERT, KIND.SYNTAX, KIND.MISSING]);
const CORPUS_DEFECTS_HEADING = "corpus defects (fail on Deno 2.1.10 too; not counted):";
const classOf = (kind) => (CORPUS_DEFECT_KINDS.has(kind) ? FINDING_CLASS.CORPUS_DEFECT : FINDING_CLASS.UNSUPPORTED);

const MACRO_ATTRIBUTE = /\bwith\s*\{\s*(["']?)type\1\s*:\s*(["'])macro\2\s*\}/g;
// Deno 2 and the kernel's parser reject the removed `assert { type: ... }` syntax; it is reported, then read as `with`.
const IMPORT_ASSERTION = /(\bfrom\s+(?:"[^"\n]*"|'[^'\n]*'))\s+assert(\s*\{)/g;
const IMPORT_ASSERTION_ITEM = "assert { ... } on an import (use with)";
const PERCENT_MAGIC = /^[ \t]*(%{1,2}[A-Za-z_]\w*)/m;
const SHELL_MAGIC = /^(![^\s!][^\s]*)/m;

const knownMembers = new Set(DENO_MEMBERS);
const implementedMembers = new Set(IMPLEMENTED_MEMBERS);
const membersWithChildren = new Set(DENO_MEMBERS.flatMap((member) => {
  const parts = member.split(".");
  return parts.slice(1).map((_, i) => parts.slice(0, i + 1).join("."));
}));

/** DENOC-016: the unsupported item for a `Deno.<path>` use, or null when the kernel supports it. */
export function unsupportedDenoMember(parts) {
  let known = 0;
  for (let n = 1; n <= parts.length; n++) {
    if (knownMembers.has(parts.slice(0, n).join("."))) known = n;
  }
  if (known === 0) return `${DENO_GLOBAL}.${parts[0]}`;
  const knownPath = parts.slice(0, known).join(".");
  if (!implementedMembers.has(knownPath)) return `${DENO_GLOBAL}.${knownPath}`;
  if (known < parts.length && membersWithChildren.has(knownPath)) return `${DENO_GLOBAL}.${parts.slice(0, known + 1).join(".")}`;
  return null;
}

class Findings {
  constructor() {
    this.items = new Map();
  }

  add(kind, item, where, detail) {
    const key = `${kind}\0${item}`;
    const entry = this.items.get(key);
    if (entry) {
      entry.count++;
      if (entry.locations.length < MAX_LOCATIONS && !entry.locations.includes(where)) entry.locations.push(where);
    } else {
      this.items.set(key, { kind, item, count: 1, first: where, locations: [where], ...(detail ? { detail } : {}) });
    }
  }

  list() {
    return [...this.items.values()].map((f) => ({ ...f, class: classOf(f.kind) }));
  }
}

const MAX_LOCATIONS = 20;

class Tally {
  constructor() {
    this.counts = new Map();
  }

  add(item, where = "") {
    const entry = this.counts.get(item);
    if (entry) entry.count++;
    else this.counts.set(item, { count: 1, first: where });
  }

  toObject() {
    return Object.fromEntries([...this.counts.entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => [k, v.count]));
  }
}

function usage(message) {
  if (message) console.error(message);
  console.error("usage: deno-corpus-scan.mjs <dir> [--json <out>]");
  process.exit(EXIT.ERROR);
}

function parseArgs(argv) {
  const args = { dir: null, json: null };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--json") {
      args.json = argv[++i];
      if (!args.json) usage("--json needs a path");
    } else if (args.dir === null && !argv[i].startsWith("--")) {
      args.dir = argv[i];
    } else {
      usage(`unexpected argument: ${argv[i]}`);
    }
  }
  if (args.dir === null) usage("a corpus directory is required");
  return args;
}

// ---- project config (import map) -------------------------------------------------------------------------------

const configCache = new Map();

function findConfigPath(startDir) {
  for (let dir = resolve(startDir); ; dir = dirname(dir)) {
    for (const name of CONFIG_NAMES) {
      const candidate = join(dir, name);
      if (existsSync(candidate)) return candidate;
    }
    if (dirname(dir) === dir) return null;
  }
}

/** The import map for the project containing `dir`, or `{ map: null, path: null }`; load errors become findings once. */
function loadProject(dir, findings) {
  const configPath = findConfigPath(dir);
  if (configPath === null) return { map: null, path: null };
  const cached = configCache.get(configPath);
  if (cached) return cached;
  let project = { map: null, path: configPath };
  try {
    const config = parseJsonc(readFileSync(configPath, "utf8"));
    let source = config;
    let sourcePath = configPath;
    if (typeof config.importMap === "string") {
      sourcePath = resolve(dirname(configPath), config.importMap);
      source = parseJsonc(readFileSync(sourcePath, "utf8"));
    }
    project = { map: parseImportMap(source, pathToFileURL(sourcePath).href), path: configPath };
  } catch (err) {
    findings.add(KIND.CONFIG, configPath, `${configPath}: ${err.message}`);
  }
  configCache.set(configPath, project);
  return project;
}

// ---- JavaScript analysis ---------------------------------------------------------------------------------------

const transpilers = {
  ts: new Bun.Transpiler({ loader: "ts", macro: false }),
  tsx: new Bun.Transpiler({ loader: "tsx", macro: false }),
};

function transpile(code, loader) {
  const order = loader === "tsx" ? ["tsx", "ts"] : ["ts", "tsx"];
  let firstError;
  for (const name of order) {
    try {
      return transpilers[name].transformSync(code);
    } catch (err) {
      firstError ??= err;
    }
  }
  throw firstError;
}

function lineOf(node) {
  return node.loc?.start.line ?? 0;
}

function isMember(node, object) {
  return node?.type === "MemberExpression" && node.object === object;
}

function propertyName(member) {
  if (!member.computed) return member.property.name;
  return member.property.type === "Literal" && typeof member.property.value === "string" ? member.property.value : null;
}

/** DENOC-016: every Deno member, indirect access, global, import.meta member and dax member in transpiled JS. */
function parseJs(js) {
  return parse(js, { ecmaVersion: "latest", sourceType: "module", allowAwaitOutsideFunction: true, locations: true });
}

function declaredNames(program) {
  const declared = new Set();
  const declare = (node) => declared.add(node.name);
  simple(program, {
    VariablePattern: declare,
    ImportSpecifier: (node) => declare(node.local),
    ImportDefaultSpecifier: (node) => declare(node.local),
    ImportNamespaceSpecifier: (node) => declare(node.local),
  });
  return declared;
}

/** Names the code declares anywhere, or null when it does not transpile or parse (reported when the cell is scanned). */
function declaredIn(code) {
  try {
    return declaredNames(parseJs(transpile(code.replace(IMPORT_ASSERTION, "$1 with$2").replace(MACRO_ATTRIBUTE, ""), "ts")));
  } catch {
    return null;
  }
}

function analyze(js, declaredElsewhere = new Set()) {
  const program = parseJs(js);
  const declared = new Set([...declaredNames(program), ...declaredElsewhere]);

  const uses = { deno: [], indirectDeno: [], globals: [], meta: [], dax: [], indirectDax: [] };

  ancestor(program, {
    Identifier(node, _state, anc) {
      const parent = anc[anc.length - 2];
      if (parent?.type === "UnaryExpression" && parent.operator === "typeof") return;
      if (node.name === DENO_GLOBAL) denoReference(node, anc, uses);
      else if (node.name === DAX_IDENTIFIER) daxReference(node, anc, uses);
      else if (SCANNED_GLOBALS.has(node.name) && !declared.has(node.name)) uses.globals.push({ item: node.name, line: lineOf(node) });
    },
    MemberExpression(node) {
      if (node.object.type === "Identifier" && GLOBAL_OBJECTS.has(node.object.name) && propertyName(node) === DENO_GLOBAL) {
        uses.indirectDeno.push({ item: `${node.object.name}.${DENO_GLOBAL}`, line: lineOf(node) });
      }
      if (node.object.type === "MetaProperty" && node.object.meta.name === "import") {
        const name = propertyName(node);
        uses.meta.push({ item: name === null ? "import.meta[...]" : `import.meta.${name}`, line: lineOf(node) });
      }
    },
    MetaProperty(node, _state, anc) {
      if (node.meta.name === "import" && !isMember(anc[anc.length - 2], node)) uses.meta.push({ item: "import.meta", line: lineOf(node) });
    },
  });
  return uses;
}

function denoReference(node, anc, uses) {
  const parts = [];
  let current = node;
  let index = anc.length - 1;
  while (isMember(anc[index - 1], current) && !anc[index - 1].computed) {
    current = anc[index - 1];
    parts.push(current.property.name);
    index--;
  }
  if (parts.length > 0) {
    uses.deno.push({ parts, line: lineOf(node) });
    return;
  }
  const parent = anc[anc.length - 2];
  let item = `aliasing ${DENO_GLOBAL}`;
  if (isMember(parent, node)) item = `${DENO_GLOBAL}[...]`;
  else if (parent?.type === "VariableDeclarator" && parent.init === node && parent.id.type === "ObjectPattern") item = `destructuring ${DENO_GLOBAL}`;
  uses.indirectDeno.push({ item, line: lineOf(node) });
}

function daxReference(node, anc, uses) {
  const line = lineOf(node);
  const parent = anc[anc.length - 2];
  const add = (member) => uses.dax.push({ member, line });
  if (parent?.type === "TaggedTemplateExpression" && parent.tag === node) {
    add(DAX_TEMPLATE);
    const next = anc[anc.length - 3];
    const name = isMember(next, parent) ? propertyName(next) : null;
    if (name) add(`${DAX_TEMPLATE}.${name}`);
    return;
  }
  if (isMember(parent, node)) {
    const name = propertyName(parent);
    if (name === null) {
      uses.indirectDax.push({ item: `${DAX_IDENTIFIER}[...]`, line });
      return;
    }
    add(`${DAX_IDENTIFIER}.${name}`);
    const call = anc[anc.length - 3];
    if (DAX_CHAINED_CALLS.has(name) && call?.type === "CallExpression" && call.callee === parent) {
      const next = anc[anc.length - 4];
      const method = isMember(next, call) ? propertyName(next) : null;
      if (method) add(`${DAX_IDENTIFIER}.${name}().${method}`);
    }
    return;
  }
  if (parent?.type === "VariableDeclarator" && parent.init === node && parent.id.type === "ObjectPattern") {
    for (const prop of parent.id.properties) {
      if (prop.type === "Property" && !prop.computed && prop.key.type === "Identifier") add(`${DAX_IDENTIFIER}.${prop.key.name}`);
      else uses.indirectDax.push({ item: `destructuring ${DAX_IDENTIFIER}`, line });
    }
    return;
  }
  uses.indirectDax.push({ item: `aliasing ${DAX_IDENTIFIER}`, line });
}

// ---- the scan --------------------------------------------------------------------------------------------------

function schemeOf(href) {
  return href.slice(0, href.indexOf(":")).toLowerCase();
}

class Scanner {
  constructor(daxCases) {
    this.findings = new Findings();
    this.schemes = new Tally();
    this.denoMembers = new Tally();
    this.dax = new Tally();
    this.daxCases = new Set(Object.keys(daxCases));
    this.visitedModules = new Set();
    this.stats = { notebooks: 0, deno: 0, otherKernel: 0, skipped: [], cells: 0, modules: 0 };
  }

  scanNotebook(path) {
    let notebook;
    try {
      notebook = JSON.parse(readFileSync(path, "utf8"));
    } catch (err) {
      if (!(err instanceof SyntaxError)) throw err;
      this.stats.skipped.push(path);
      console.log(`skipped: not valid JSON: ${path}`);
      return;
    }
    this.stats.notebooks++;
    if (notebook?.metadata?.kernelspec?.name !== DENO_KERNEL_NAME) {
      this.stats.otherKernel++;
      return;
    }
    this.stats.deno++;
    const project = loadProject(dirname(path), this.findings);
    const referrer = pathToFileURL(path).href;
    const codeCells = (notebook.cells ?? []).filter((cell) => cell.cell_type === "code");
    // Cells share one scope: a global read in one cell may be a variable another cell declares.
    const declaredElsewhere = new Set(codeCells.flatMap((cell) => [...(declaredIn(cellSource(cell)) ?? [])]));
    (notebook.cells ?? []).forEach((cell, index) => {
      if (cell.cell_type !== "code") return;
      this.stats.cells++;
      this.scanSource(cellSource(cell), { where: (line) => `${path}:cell ${index + 1}${line ? ` line ${line}` : ""}`, loader: "ts", project, referrer, file: path, declaredElsewhere });
    });
  }

  scanSource(originalCode, ctx) {
    const here = ctx.where(0);
    let code = originalCode;
    if (IMPORT_ASSERTION.test(code)) {
      this.findings.add(KIND.ASSERT, IMPORT_ASSERTION_ITEM, here);
      code = code.replace(IMPORT_ASSERTION, "$1 with$2");
    }
    IMPORT_ASSERTION.lastIndex = 0;
    const magic = PERCENT_MAGIC.exec(code);
    if (magic) {
      for (const match of code.matchAll(new RegExp(PERCENT_MAGIC.source, "gm"))) this.findings.add(KIND.MAGIC, match[1], here);
      return;
    }
    let specifiers;
    try {
      specifiers = cellImportSpecifiers(code);
    } catch (err) {
      this.syntaxFailure(code, err, here, "imports", strippedForDiagnosis(code));
      return;
    }
    for (const spec of specifiers) this.scanSpecifier(spec, ctx);
    let js;
    try {
      js = transpile(code.replace(MACRO_ATTRIBUTE, ""), ctx.loader);
    } catch (err) {
      this.syntaxFailure(code, err, here, "transpile", code);
      return;
    }
    let uses;
    try {
      uses = analyze(js, ctx.declaredElsewhere);
    } catch (err) {
      this.syntaxFailure(code, err, here, "scan", js);
      return;
    }
    this.record(uses, ctx);
  }

  syntaxFailure(code, err, where, stage, shown) {
    const shell = SHELL_MAGIC.exec(code);
    if (shell) {
      this.findings.add(KIND.MAGIC, shell[1], where);
      return;
    }
    const message = firstLine(err.message ?? String(err));
    const position = /\((\d+):(\d+)\)|:(\d+):(\d+):/.exec(message);
    const line = position ? Number(position[1] ?? position[3]) : 0;
    const snippet = line > 0 ? (shown.split("\n")[line - 1] ?? "").trim().slice(0, 140) : "";
    this.findings.add(KIND.SYNTAX, message, where, `${stage}: ${snippet}`);
  }

  record(uses, ctx) {
    for (const { parts, line } of uses.deno) {
      this.denoMembers.add(`${DENO_GLOBAL}.${parts.join(".")}`);
      const item = unsupportedDenoMember(parts);
      if (item) this.findings.add(KIND.DENO_MEMBER, item, ctx.where(line));
    }
    for (const { item, line } of uses.indirectDeno) this.findings.add(KIND.INDIRECT_DENO, item, ctx.where(line));
    for (const { item, line } of uses.globals) {
      if (!SUPPORTED_GLOBALS.includes(item)) this.findings.add(KIND.GLOBAL, item, ctx.where(line));
    }
    for (const { item, line } of uses.meta) {
      const name = item.slice("import.meta.".length);
      if (!SUPPORTED_IMPORT_META.includes(name) || !item.startsWith("import.meta.")) this.findings.add(KIND.IMPORT_META, item, ctx.where(line));
    }
    for (const { member, line } of uses.dax) {
      this.dax.add(member);
      if (!this.daxCases.has(member)) this.findings.add(KIND.DAX_MEMBER, member, ctx.where(line));
    }
    for (const { item, line } of uses.indirectDax) this.findings.add(KIND.INDIRECT_DAX, item, ctx.where(line));
  }

  scanSpecifier({ specifier, attributes }, ctx) {
    const here = ctx.where(0);
    if (attributes?.type === "macro") this.findings.add(KIND.MACRO, specifier, here);
    const target = ctx.project.map ? resolveImport(ctx.project.map, specifier, ctx.referrer) : resolveImport({ imports: [], scopes: [] }, specifier, ctx.referrer);
    if (target === null) {
      this.findings.add(KIND.UNRESOLVED, specifier, here);
      return;
    }
    const scheme = schemeOf(target);
    this.schemes.add(scheme);
    if (!SUPPORTED_SCHEMES.includes(scheme)) {
      this.findings.add(KIND.SCHEME, scheme, here);
      return;
    }
    if (scheme === "node" && !isKnownBuiltin(target)) {
      this.findings.add(KIND.BUILTIN, target, here);
      return;
    }
    if (scheme === "file") this.scanModule(fileURLToPath(target), ctx, here);
  }

  scanModule(path, ctx, importedFrom) {
    const loader = MODULE_LOADERS[extname(path).toLowerCase()];
    if (!loader) return;
    const key = `${path}\0${ctx.project.path}`;
    if (this.visitedModules.has(key)) return;
    this.visitedModules.add(key);
    let code;
    try {
      code = readFileSync(path, "utf8");
    } catch (err) {
      if (err.code !== "ENOENT") throw err;
      this.findings.add(KIND.MISSING, path, importedFrom);
      return;
    }
    this.stats.modules++;
    this.scanSource(code, {
      where: (line) => `${path}${line ? `:${line}` : ""}`,
      loader,
      project: ctx.project,
      referrer: pathToFileURL(path).href,
      file: path,
    });
  }
}

/** The type-stripped text the import scan parsed, for locating its error; the original text when stripping fails. */
function strippedForDiagnosis(code) {
  try {
    return transformSync(code, { loader: "tsx", target: "esnext", tsconfigRaw: { compilerOptions: { verbatimModuleSyntax: true } }, logLevel: "silent" }).code;
  } catch {
    return code;
  }
}

function firstLine(text) {
  return String(text).split("\n")[0].slice(0, 120);
}

function formatFinding(f) {
  return `${f.kind.padEnd(20)} ${f.item}  (${f.count}x, first ${f.first})`;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const root = resolve(args.dir);
  let daxCases;
  try {
    daxCases = JSON.parse(readFileSync(DAX_CASES_PATH, "utf8"));
  } catch (err) {
    console.error(`cannot read ${DAX_CASES_PATH}: ${err.message}`);
    process.exit(EXIT.ERROR);
  }
  await loadTypeStripper("esbuild");

  const scanner = new Scanner(daxCases);
  const notices = [];
  for (const notebook of findNotebooks(root, [], notices)) scanner.scanNotebook(notebook);
  for (const notice of notices) console.log(notice);

  const all = scanner.findings.list();
  const findings = all.filter((f) => f.class === FINDING_CLASS.UNSUPPORTED);
  const defects = all.filter((f) => f.class === FINDING_CLASS.CORPUS_DEFECT);
  for (const finding of findings) console.log(formatFinding(finding));
  if (defects.length > 0) {
    console.log(CORPUS_DEFECTS_HEADING);
    for (const defect of defects) console.log(`  ${formatFinding(defect)}`);
  }
  const { stats } = scanner;
  const untested = findings.filter((f) => f.kind === KIND.DAX_MEMBER).map((f) => f.item);
  console.log(
    `scanned ${stats.notebooks} notebooks (${stats.deno} deno, ${stats.otherKernel} other kernel), ${stats.skipped.length} not valid JSON, ` +
      `${stats.cells} code cells, ${stats.modules} helper modules under ${relative(process.cwd(), root) || "."}`,
  );
  console.log(`schemes: ${JSON.stringify(scanner.schemes.toObject())}; dax members used: ${Object.keys(scanner.dax.toObject()).length}`);
  console.log(`${findings.length} unsupported item(s), ${defects.length} corpus defect(s)`);

  if (args.json) {
    writeFileSync(
      args.json,
      JSON.stringify(
        {
          corpus: root,
          stats,
          schemes: scanner.schemes.toObject(),
          denoMembers: scanner.denoMembers.toObject(),
          findings: all,
          dax: { members: scanner.dax.toObject(), untested },
        },
        null,
        2,
      ) + "\n",
    );
  }
  process.exit(findings.length > 0 ? EXIT.FINDINGS : EXIT.OK);
}

await main();
