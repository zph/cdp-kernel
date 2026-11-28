// DENOC-017, DENOC-019, DENOC-021 (and DENOC-020 for the hooks): scripts/deno-corpus-check.mjs, run under Bun with the
// safe flags against fixture corpora, a local fixture server standing in for https://fx.test and temp caches.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { parse } from "acorn";
import { full } from "acorn-walk";
import { transformSync } from "esbuild";
import { hasBun } from "./bun.ts";
import { jsrFixture, startFixtureServer, type FixtureFile } from "./deno-fixture-server.ts";

const SCRIPT = resolve("scripts/deno-corpus-check.mjs");
const FIXTURES = resolve("test/fixtures/deno-corpus");
const CHECK = join(FIXTURES, "check");
const HOOKS = resolve("test/deno-check-test-hooks.mjs");
const BUN_FLAGS = ["--no-install", "--no-env-file", "--no-macros"];
const SENTINEL_NAMES = [
  "sentinel-ran.txt", // top-level code of a corpus module
  "macro-ran.txt", // a quoted-key macro
  "env-ran.txt", // a check that read the project's .env
  "preload-ran.txt", // bunfig.toml preload
  "pkg/postinstall-ran.txt", // lifecycle script of the file: dependency
  "pkg/index-ran.txt", // top-level code of the file: dependency
  "node_modules/sentinel-pkg/postinstall-ran.txt",
  "node_modules/sentinel-pkg/index-ran.txt",
];
const skip = hasBun() ? false : "bun is not installed";
const HOST = "https://fx.test";

const REMOTE_FILES: Record<string, FixtureFile> = {
  "/remote.ts": { body: 'import { dep } from "./dep.ts";\nexport const r = dep + String(process.env.NODE_ENV);\n' },
  "/dep.ts": { body: "export const dep = 1;\n" },
  "/dyn.ts": { body: "export const d = 1;\n" },
  "/vanish.ts": { body: "export const v = 1;\n" },
  "/after.ts": { body: "export const a = 1;\n" },
  ...jsrFixture({ scope: "fx", name: "pkg", versions: { "1.0.0": { files: { "/mod.ts": "export const p = 1;\n" }, exports: { ".": "./mod.ts" } } } }).files,
};

interface Run {
  status: number | null;
  out: string;
  stderr: string;
  cache: string;
  npmCalls: string[];
  requests: Map<string, number>;
}

async function check(t: { after(fn: () => void): void }, dir: string, args: string[] = [], options: { hooks?: string | null; files?: Record<string, FixtureFile> } = {}): Promise<Run> {
  const server = await startFixtureServer(options.files ?? REMOTE_FILES);
  const work = mkdtempSync(join(tmpdir(), "denoc-check-"));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  const cache = join(work, "module-cache");
  const npmLog = join(work, "npm.log");
  writeFileSync(join(work, ".deno-test-hooks.json"), JSON.stringify({ origin: server.origin, npmLog }));
  const hooks = options.hooks === undefined ? HOOKS : options.hooks;
  const run = await new Promise<{ status: number | null; stdout: string; stderr: string }>((done, fail) => {
    // Asynchronous: the in-process fixture server must keep serving while the script runs.
    const child = spawn("bun", [...BUN_FLAGS, SCRIPT, dir, ...args, ...(hooks === null ? [] : ["--test-hooks", hooks])], {
      cwd: work,
      env: { ...process.env, DENO_NO_UPDATE_CHECK: "1", CDPK_DENO_CACHE_DIR: cache, XDG_CACHE_HOME: join(work, "xdg"), JSR_URL: `${HOST}/` },
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("error", fail);
    child.on("close", (status) => done({ status, stdout, stderr }));
  });
  const requests = new Map(server.requests);
  await server.close();
  const npmCalls = existsSync(npmLog) ? readFileSync(npmLog, "utf8").trim().split("\n").filter(Boolean) : [];
  return { status: run.status, out: run.stdout, stderr: run.stderr, cache, npmCalls, requests };
}

/**
 * A temp copy of the sentinel fixture with its `file:` dependency really installed (offline, --ignore-scripts, as the
 * loader installs npm packages), so every sentinel is a file that only appears if corpus or project code ran.
 */
function sentinelCorpus(t: { after(fn: () => void): void }): { dir: string; sentinels: string[] } {
  const dir = mkdtempSync(join(tmpdir(), "denoc-sentinel-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  cpSync(join(FIXTURES, "sentinel"), dir, { recursive: true });
  const install = spawnSync("bun", ["install", "--ignore-scripts", "--no-env-file"], { cwd: dir, encoding: "utf8", env: { ...process.env, BUN_INSTALL_CACHE_DIR: join(dir, ".bun-cache") } });
  assert.equal(install.status, 0, `bun install failed: ${install.stdout}${install.stderr}`);
  assert.ok(existsSync(join(dir, "node_modules/sentinel-pkg/package.json")), "the file: dependency was installed");
  const sentinels = SENTINEL_NAMES.map((n) => join(dir, n));
  for (const f of sentinels) assert.equal(existsSync(f), false, `${f} exists before the check: --ignore-scripts did not hold`);
  return { dir, sentinels };
}

const files = (dir: string): string[] => (existsSync(dir) ? readdirSync(dir, { recursive: true }).map(String) : []);

test("DENOC-017 every fixture notebook resolves and transpiles", { skip }, async (t) => {
  const r = await check(t, join(CHECK, "ok"));
  assert.equal(r.status, 0, r.out + r.stderr);
  assert.match(r.out, /^OK .*ok\.ipynb$/m);
  assert.match(r.out, /deno notebooks: 1 found, 1 distinct by cell code \(each checked in its own directory\), 1 OK, 0 failed/);
  assert.ok(r.npmCalls.length > 0, "npm: went through the injected installer");
  assert.ok((r.requests.get("/@fx/pkg/meta.json") ?? 0) > 0 && (r.requests.get("/@fx/pkg/1.0.0/mod.ts") ?? 0) > 0, "jsr: came from the registry fixture");
  assert.ok((r.requests.get("/dyn.ts") ?? 0) > 0, "a literal dynamic import is prepared too");
  // L7 and N2 informational lines.
  assert.match(r.out, /^INFO no lock entry: https:\/\/fx\.test\/remote\.ts$/m);
  assert.match(r.out, /^INFO exposure https:\/\/fx\.test\/remote\.ts: .*NODE_ENV/m);
  assert.doesNotMatch(r.out, /^FAIL /m);
});

test("DENOC-017 broken import reported with notebook, cell, specifier", { skip }, async (t) => {
  const r = await check(t, join(CHECK, "broken"));
  assert.equal(r.status, 1, r.out + r.stderr);
  assert.match(r.out, /^FAIL .*broken\.ipynb cell 2: fx\/nope\.ts: .+/m);
  assert.match(r.out, /deno notebooks: 1 found, 1 distinct by cell code \(each checked in its own directory\), 0 OK, 1 failed/);
  // A cell that does not parse is a corpus defect, not a kernel failure.
  assert.match(r.out, /^DEFECT .*broken\.ipynb cell 3: corpus defect .*not counted/m);
  assert.doesNotMatch(r.out, /^FAIL .* cell 3:/m);
});

test("DENOC-017 missing local module is a corpus defect, not a failure", { skip }, async (t) => {
  const r = await check(t, join(CHECK, "missing"));
  assert.equal(r.status, 0, r.out + r.stderr);
  assert.match(r.out, /^DEFECT .*missing\.ipynb cell 2: \.\/nope\.ts: missing module .*nope\.ts \(fails on Deno too; not counted\)$/m);
  assert.doesNotMatch(r.out, /^FAIL /m);
  assert.match(r.out, /deno notebooks: 1 found, 1 distinct by cell code \(each checked in its own directory\), 1 OK, 0 failed/);
});

test("DENOC-017 type-only import of a missing module is not an error", { skip }, async (t) => {
  const r = await check(t, join(CHECK, "ok"));
  assert.equal(r.status, 0, r.out);
  assert.doesNotMatch(r.out, /missing-types/);
});

function notebookJson(...cells: string[]): string {
  return JSON.stringify({
    cells: cells.map((source) => ({ cell_type: "code", execution_count: null, metadata: {}, outputs: [], source: [source] })),
    metadata: { kernelspec: { display_name: "deno", language: "typescript", name: "deno" } },
    nbformat: 4,
    nbformat_minor: 5,
  });
}

test("DENOC-017 identical notebooks are checked once", { skip }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "denoc-dup-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const nb = notebookJson("const x = 1;", "const y = 2;");
  writeFileSync(join(dir, "a.ipynb"), nb);
  writeFileSync(join(dir, "b.ipynb"), nb);
  writeFileSync(join(dir, "c.ipynb"), "not json");
  const r = await check(t, dir);
  assert.equal(r.status, 0, r.out + r.stderr);
  assert.match(r.out, /deno notebooks: 2 found, 1 distinct by cell code \(each checked in its own directory\), 1 OK, 0 failed\nnot checked: 0 notebooks whose kernelspec is not deno, 1 not valid JSON/);
  assert.match(r.out, /^skipped: not valid JSON: .*c\.ipynb$/m);
});

test("DENOC-017 identical cells in two directories are both checked", { skip }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "denoc-dirs-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const sub of ["a", "b"]) mkdirSync(join(dir, sub));
  writeFileSync(join(dir, "deno.json"), "{}");
  writeFileSync(join(dir, "a", "nb.ipynb"), notebookJson('import { h } from "./h.ts";'));
  writeFileSync(join(dir, "b", "nb.ipynb"), notebookJson('import { h } from "./h.ts";'));
  writeFileSync(join(dir, "a", "h.ts"), "export const h = 1;\n");
  writeFileSync(join(dir, "b", "h.ts"), "export const h = ;\n");
  const r = await check(t, dir);
  assert.equal(r.status, 1, r.out + r.stderr);
  assert.match(r.out, /deno notebooks: 2 found, 1 distinct by cell code \(each checked in its own directory\), 1 OK, 1 failed/);
  assert.match(r.out, /^FAIL .*\/b\/nb\.ipynb cell 1: \.\/h\.ts: /m);
});

test("DENOC-017 unmapped bare specifier that Bun cannot resolve fails the check", { skip }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "denoc-bare-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "nb.ipynb"), notebookJson('import _ from "definitely-not-a-package-xyz";'));
  const r = await check(t, dir);
  assert.equal(r.status, 1, r.out + r.stderr);
  assert.match(r.out, /^FAIL .*nb\.ipynb cell 1: definitely-not-a-package-xyz: .+/m);
});

test("DENOC-017 unknown node: builtin fails the check", { skip }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "denoc-node-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "nb.ipynb"), notebookJson('import "node:does-not-exist";', 'import { join } from "node:path";'));
  const r = await check(t, dir);
  assert.equal(r.status, 1, r.out + r.stderr);
  assert.match(r.out, /^FAIL .*nb\.ipynb cell 1: node:does-not-exist: .+/m);
  assert.doesNotMatch(r.out, /^FAIL .* cell 2:/m, "a real builtin passes");
});

function helperProject(t: { after(fn: () => void): void }, helper: string, config = "{}"): string {
  const dir = mkdtempSync(join(tmpdir(), "denoc-helper-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "deno.json"), config);
  writeFileSync(join(dir, "h.ts"), helper);
  writeFileSync(join(dir, "nb.ipynb"), notebookJson('import { h } from "./h.ts";'));
  return dir;
}

test("DENOC-017 unresolvable bare import inside a helper module fails the check", { skip }, async (t) => {
  const dir = helperProject(t, 'import x from "definitely-not-a-package-xyz";\nexport const h = x;\n');
  const r = await check(t, dir);
  assert.equal(r.status, 1, r.out + r.stderr);
  assert.match(r.out, /^FAIL .*nb\.ipynb cell 1: .*\/h\.ts: definitely-not-a-package-xyz: .+/m);
});

test("DENOC-017 unknown node: builtin inside a helper module fails the check", { skip }, async (t) => {
  const dir = helperProject(t, 'import "node:does-not-exist";\nimport { join } from "node:path";\nexport const h = join;\n');
  const r = await check(t, dir);
  assert.equal(r.status, 1, r.out + r.stderr);
  assert.match(r.out, /^FAIL .*nb\.ipynb cell 1: .*\/h\.ts: node:does-not-exist: .+/m);
  assert.doesNotMatch(r.out, /node:path: /, "a real builtin passes");
});

test("DENOC-017 summary says distinct by cell code and what was not checked", { skip }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "denoc-labels-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "a.ipynb"), notebookJson("const x = 1;"));
  writeFileSync(join(dir, "b.ipynb"), notebookJson("const x = 1;"));
  writeFileSync(join(dir, "c.ipynb"), "not json");
  writeFileSync(join(dir, "py.ipynb"), JSON.stringify({ cells: [], metadata: { kernelspec: { name: "python3" } }, nbformat: 4, nbformat_minor: 5 }));
  const r = await check(t, dir);
  assert.equal(r.status, 0, r.out + r.stderr);
  assert.match(r.out, /^deno notebooks: 2 found, 1 distinct by cell code \(each checked in its own directory\), 1 OK, 0 failed$/m);
  assert.match(r.out, /^not checked: 1 notebooks whose kernelspec is not deno, 1 not valid JSON$/m);
});

test("DENOC-016 DENOC-017 symlinked notebook inside the corpus is followed once and listed", { skip }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "denoc-link-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, "real"));
  writeFileSync(join(dir, "real", "a.ipynb"), notebookJson("const x = 1;"));
  symlinkSync(join(dir, "real", "a.ipynb"), join(dir, "link.ipynb"));
  const r = await check(t, dir);
  assert.equal(r.status, 0, r.out + r.stderr);
  assert.match(r.out, /^INFO symlinked notebook .*\/link\.ipynb -> .*\/real\/a\.ipynb$/m);
  assert.match(r.out, /^deno notebooks: 1 found, 1 distinct/m);
  const scanRun = spawnSync("bun", [...BUN_FLAGS, resolve("scripts/deno-corpus-scan.mjs"), dir], { encoding: "utf8" });
  assert.match(scanRun.stdout, /^INFO symlinked notebook .*\/link\.ipynb -> .*\/real\/a\.ipynb$/m);
  assert.match(scanRun.stdout, /scanned 1 notebooks/);
});

test("DENOC-016 DENOC-017 symlinked notebook pointing outside the corpus is listed as skipped", { skip }, async (t) => {
  const base = mkdtempSync(join(tmpdir(), "denoc-link-out-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const corpus = join(base, "corpus");
  mkdirSync(corpus);
  writeFileSync(join(base, "outside.ipynb"), notebookJson("const x = 1;"));
  symlinkSync(join(base, "outside.ipynb"), join(corpus, "out.ipynb"));
  const r = await check(t, corpus);
  assert.equal(r.status, 0, r.out + r.stderr);
  assert.match(r.out, /^INFO skipped symlinked notebook .*\/corpus\/out\.ipynb -> .*\/outside\.ipynb: outside the corpus$/m);
  assert.match(r.out, /^deno notebooks: 0 found/m);
});

const CONFIG_REJECTED = /cannot use project config .*deno\.json: /;

test("DENOC-003 checker: an unparseable deno.json fails remote imports naming the config, like the kernel", { skip }, async (t) => {
  const dir = helperProject(t, "export const h = 1;\n", "{ <<<<<<< HEAD");
  writeFileSync(join(dir, "nb.ipynb"), notebookJson('import { h } from "./h.ts";', 'import { r } from "https://fx.test/remote.ts";'));
  const r = await check(t, dir);
  assert.equal(r.status, 1, r.out + r.stderr);
  assert.match(r.out, new RegExp(`^FAIL .*nb\\.ipynb cell 2: https://fx\\.test/remote\\.ts: ${CONFIG_REJECTED.source}`, "m"));
  assert.doesNotMatch(r.out, /^FAIL .* cell [01]:/m, "the local import still loads");
});

test("DENOC-003 checker: a deno.json in an untrusted directory fails remote imports naming the config, like the kernel", { skip }, async (t) => {
  const dir = helperProject(t, "export const h = 1;\n");
  writeFileSync(join(dir, "nb.ipynb"), notebookJson('import { h } from "./h.ts";', 'import { r } from "https://fx.test/remote.ts";'));
  chmodSync(dir, 0o777);
  const r = await check(t, dir);
  assert.equal(r.status, 1, r.out + r.stderr);
  assert.match(r.out, new RegExp(`^FAIL .*nb\\.ipynb cell 2: https://fx\\.test/remote\\.ts: ${CONFIG_REJECTED.source}`, "m"));
  assert.doesNotMatch(r.out, /^FAIL .* cell [01]:/m, "the local import still loads");
});

test("DENOC-003 conflicted lockfile fails closed in the check naming the lockfile", { skip }, async (t) => {
  const r = await check(t, join(CHECK, "conflict"));
  assert.equal(r.status, 1, r.out + r.stderr);
  assert.match(r.out, /^FAIL .*conflict\.ipynb cell 0: .*deno\.lock: cannot use lockfile .*deno\.lock/m);
});

test("DENOC-019 checker: sentinels absent", { skip }, async (t) => {
  const { dir, sentinels } = sentinelCorpus(t);
  const r = await check(t, dir);
  assert.ok(r.status === 0 || r.status === 1, r.out + r.stderr);
  for (const f of sentinels) assert.equal(existsSync(f), false, `${f} was written: a corpus, project or package module ran`);
  assert.doesNotMatch(r.out, /^FAIL .* cell 2:/m, "the bare import of the installed package resolves without running it");
});

test("DENOC-019 prefetch: sentinels absent", { skip }, async (t) => {
  const { dir, sentinels } = sentinelCorpus(t);
  const r = await check(t, dir, ["--prefetch"]);
  assert.ok(r.status === 0 || r.status === 1, r.out + r.stderr);
  for (const f of sentinels) assert.equal(existsSync(f), false, `${f} was written: a corpus, project or package module ran`);
});

test("DENOC-019 quoted-key macro refused", { skip }, async (t) => {
  const { dir } = sentinelCorpus(t);
  const r = await check(t, dir);
  assert.equal(existsSync(join(dir, "macro-ran.txt")), false, "the macro was expanded");
  assert.equal(r.status, 1, r.out + r.stderr);
  assert.match(r.out, /^FAIL .*sentinel\.ipynb cell 1: \.\/sentinel\.ts: .*Macros are disabled/m);
});

const REPO_REFERENCE_ROOTS = ["scripts/deno-corpus-check.mjs", "scripts/deno-corpus-scan.mjs", "runtime/deno-loader.mjs"];
const MODULE_EXTENSIONS = ["", ".ts", ".mts", ".mjs", ".js"];

function repoFile(from: string, specifier: string): string | null {
  const base = resolve(dirname(from), specifier);
  return MODULE_EXTENSIONS.map((e) => base + e).find((p) => p.startsWith(`${resolve(".")}/`) && existsSync(p) && !p.includes("/node_modules/") && /\.[cm]?[jt]s$/.test(p)) ?? null;
}

function moduleAst(path: string) {
  const text = readFileSync(path, "utf8");
  const js = /\.[cm]?ts$/.test(path) ? transformSync(text, { loader: "ts", format: "esm", target: "esnext" }).code : text;
  return { js, ast: parse(js, { ecmaVersion: "latest", sourceType: "module", allowAwaitOutsideFunction: true }) };
}

// A non-literal require is allowed only on a line carrying this comment (the path went through checkDenoTestHooks).
const CHECKED_REQUIRE_MARKER = "// DENOC-019: path checked by checkDenoTestHooks";
const isRequireCall = (callee: any): boolean =>
  (callee.type === "Identifier" && callee.name === "require") ||
  (callee.type === "CallExpression" && callee.callee.type === "Identifier" && callee.callee.name === "createRequire");
const lineOf = (text: string, offset: number): string => text.slice(text.lastIndexOf("\n", offset - 1) + 1, text.indexOf("\n", offset) === -1 ? undefined : text.indexOf("\n", offset));

test("DENOC-019 scripts contain no import() or non-literal require() of corpus modules", () => {
  const queue = REPO_REFERENCE_ROOTS.map((p) => resolve(p));
  const seen = new Set<string>();
  const offenders: string[] = [];
  while (queue.length > 0) {
    const path = queue.pop() as string;
    if (seen.has(path)) continue;
    seen.add(path);
    const follow = (specifier: unknown) => {
      if (typeof specifier !== "string" || !specifier.startsWith(".")) return null;
      const found = repoFile(path, specifier);
      if (found) queue.push(found);
      return found;
    };
    const { js, ast } = moduleAst(path);
    full(ast, (node: any) => {
      if (node.type === "CallExpression" && isRequireCall(node.callee)) {
        const arg = node.arguments[0];
        const literal = arg?.type === "Literal" && typeof arg.value === "string";
        if (!literal && !lineOf(js, node.start).includes(CHECKED_REQUIRE_MARKER)) offenders.push(`${path}:${node.start} require`);
      }
      if (node.type === "ImportDeclaration" || (node.type === "ExportNamedDeclaration" && node.source) || node.type === "ExportAllDeclaration") follow(node.source?.value);
      if (node.type === "ImportExpression") {
        const source = node.source;
        const literal = source.type === "Literal" && typeof source.value === "string" ? source.value : null;
        // A literal naming a repo file is fine (and followed); a bare package literal cannot be a corpus module.
        if (literal === null || (literal.startsWith(".") && follow(literal) === null)) offenders.push(`${path}:${node.start}`);
      }
    });
  }
  assert.ok(seen.size > 5, `walked ${seen.size} modules`);
  assert.deepEqual(offenders, [], "import() or require() of something that is not a literal naming a repo file (or a require marked as checked by checkDenoTestHooks)");
});

test("DENOC-021 prefetch fills the cache and proves offline load", { skip }, async (t) => {
  const r = await check(t, join(CHECK, "ok"), ["--prefetch"]);
  assert.equal(r.status, 0, r.out + r.stderr);
  assert.match(r.out, /offline: 1 of 1 distinct notebooks load from the cache/);
  assert.ok(files(r.cache).length > 0, "the cache dir holds the fetched modules");
});

test("DENOC-021 prefetch reports an offline failure", { skip }, async (t) => {
  const r = await check(t, join(CHECK, "vanish"), ["--prefetch"]);
  assert.match(r.out, /^OK .*vanish\.ipynb$/m, "the online pass succeeds");
  assert.equal(r.status, 1, r.out + r.stderr);
  assert.match(r.out, /^FAIL \(offline\) .*vanish\.ipynb cell 1: fx\/vanish\.ts: .*offline/m);
  assert.match(r.out, /offline: 0 of 1 distinct notebooks load from the cache/);
});

function dynamicImportProject(t: { after(fn: () => void): void }): string {
  const dir = mkdtempSync(join(tmpdir(), "denoc-dyn-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "deno.json"), JSON.stringify({ imports: { "fx/": `${HOST}/` } }));
  writeFileSync(join(dir, "h.ts"), 'export const load = () => import("fx/not-served.ts");\n');
  writeFileSync(join(dir, "nb.ipynb"), notebookJson('import { load } from "./h.ts";'));
  return dir;
}

test("DENOC-021 prefetch fails on a literal dynamic import it could not fetch", { skip }, async (t) => {
  const dir = dynamicImportProject(t);
  const plain = await check(t, dir);
  assert.equal(plain.status, 0, plain.out + plain.stderr);
  assert.match(plain.out, /^INFO optional-dynamic-import: .*not-served\.ts/m, "a plain check keeps the INFO line");
  const r = await check(t, dir, ["--prefetch"]);
  assert.equal(r.status, 1, r.out + r.stderr);
  assert.match(r.out, /^FAIL optional dynamic import .*not-served\.ts/m, "online pass");
  assert.match(r.out, /^FAIL \(offline\) optional dynamic import .*not-served\.ts/m, "offline pass");
});

test("DENOC-020 checker test hooks outside test/ are refused", { skip }, async (t) => {
  const outside = mkdtempSync(join(tmpdir(), "denoc-hooks-"));
  t.after(() => rmSync(outside, { recursive: true, force: true }));
  const hooks = join(outside, "hooks.mjs");
  writeFileSync(hooks, `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(join(outside, "loaded"))}, "x");\nexport const fetch = () => { throw new Error("loaded"); };\n`);
  const r = await check(t, join(CHECK, "ok"), [], { hooks });
  assert.equal(r.status, 2, r.out + r.stderr);
  assert.match(r.stderr, /--deno-test-hooks .* test\//);
  assert.equal(existsSync(join(outside, "loaded")), false, "the module was loaded");
});
