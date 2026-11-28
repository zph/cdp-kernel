// Tripwires for the undocumented Bun behaviour the Deno loader relies on (design 0, 9.2, 17.1). Each probe runs
// under Bun (test/deno-loader/tripwire.mjs); a Bun upgrade that changes one fails here, naming the behaviour.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { hasBun } from "./bun.ts";

const SCRIPT = fileURLToPath(new URL("./deno-loader/tripwire.mjs", import.meta.url));
const BUN_FLAGS = ["--no-install", "--no-env-file", "--no-macros"];

function probe<T>(name: string): T {
  const run = spawnSync("bun", [...BUN_FLAGS, SCRIPT, name], { encoding: "utf8" });
  assert.equal(run.status, 0, `tripwire ${name} did not run: ${run.stderr}`);
  return JSON.parse(run.stdout) as T;
}

const skip = hasBun() ? false : "bun is not installed";

test("DENOC-002 tripwire: encoded specifier reaches the plugin", { skip }, () => {
  const { results, seenCount } = probe<{ results: { url: string; mode: string; ok: boolean; error?: string }[]; seenCount: number }>("encoded");
  const bad = results.filter((r) => !r.ok);
  assert.deepEqual(bad, [], "Bun no longer hands `@cdpk-remote/<encodeURIComponent(url)>.js` to a runtime onResolve plugin intact (P5)");
  assert.ok(seenCount >= results.length / 2, "the onResolve plugin was not consulted for the encoded specifiers (P5)");
});

test("DENOC-006 tripwire: failed plugin load is cached", { skip }, () => {
  const { loads, errors } = probe<{ loads: number; errors: (string | null)[] }>("failcache");
  assert.equal(loads, 1, "Bun now retries a plugin onLoad that failed while linking an importer: the prepare-before-import design (P6) can be simplified");
  assert.deepEqual(errors, ["offline once", "offline once"], "Bun no longer caches a failed dependency load for later imports (P6)");
});

test("DENOC-002 tripwire: Bun.build onResolve sees only non-elided imports", { skip }, () => {
  const { success, seen } = probe<{ success: boolean; seen: string[] }>("elision");
  assert.equal(success, true);
  assert.deepEqual(seen, ["https://h/a.ts", "https://h/side.js"], "Bun.build onResolve now sees type-only or unused TS imports, or drops side-effect imports (R1)");
});

test("DENOC-002 tripwire: file without import/export is wrapped as CJS without the suffix", { skip }, () => {
  const { plainWraps, suffixedWraps } = probe<{ plainWraps: boolean; suffixedWraps: boolean }>("cjswrap");
  assert.equal(plainWraps, true, "Bun.build no longer wraps a file with no import/export as CommonJS, so ESM_SUFFIX may be unneeded (R3)");
  assert.equal(suffixedWraps, false, "Bun.build still wraps a file as CommonJS after `export {};` is appended (R3)");
});

test("DENOC-002 tripwire: free exports needs the var suffix", { skip }, () => {
  const r = probe<{ without: string[]; withVar: string[]; conflictSuccess: boolean; conflictLogs: string[] }>("freeexports");
  assert.deepEqual(r.without, ["object", "undefined"], "Bun.build no longer turns a free `typeof exports` into \"object\": CJS_GLOBALS_SUFFIX may be unneeded (R4)");
  assert.deepEqual(r.withVar, ["undefined", "undefined"], "`var exports, module;` no longer makes `typeof exports` undefined in bundler output (R4)");
  assert.equal(r.conflictSuccess, false, "a module declaring `let exports` no longer fails with the var suffix: the retry without it may be unneeded (R4)");
  assert.match(r.conflictLogs.join("\n"), /already been declared/, "the redeclaration error text the retry matches changed (R4)");
});

test("DENOC-006 tripwire: async onResolve error surfaces", { skip }, () => {
  const { success, logs } = probe<{ success: boolean; logs: string[] }>("asyncerror");
  assert.equal(success, false);
  assert.equal(logs[0], "cannot load https://h/a.ts: offline", "an error thrown by an async Bun.build onResolve no longer surfaces as logs[0].message (R5)");
});

test("DENOC-002 tripwire: sourcemap sources path", { skip }, () => {
  const { originalSources, stackLine } = probe<{ originalSources: string[]; stackLine: string }>("sourcemap");
  assert.deepEqual(originalSources, ["tripwire-src:/proj/dir/helper.ts"], "the inline sourcemap `sources` shape changed: the fix-up to the module path may be unneeded or wrong (P8)");
  assert.match(stackLine, /at boom \(\/proj\/dir\/helper\.ts:2:13\)/, "stack lines no longer show the module path and original line after fixing `sources` (P8)");
});

test("DENOC-019 tripwire: macros:false refuses a quoted-key macro import", { skip }, () => {
  const r = probe<{ quotedSuccess: boolean; bareSuccess: boolean; sentinel: boolean }>("macro");
  assert.equal(r.quotedSuccess, false, "Bun.build with macros:false now accepts `with { \"type\": \"macro\" }` (R2)");
  assert.equal(r.bareSuccess, false, "Bun.build with macros:false now accepts `with { type: \"macro\" }` (R2)");
  assert.equal(r.sentinel, false, "a macro ran under Bun.build with macros:false (R2)");
});

test("DENOC-020 tripwire: NODE_ENV not inlined", { skip }, () => {
  const { plain, kept } = probe<{ plain: string; kept: string }>("nodeenv");
  assert.match(plain, /"development"/, "Bun.build no longer inlines process.env.NODE_ENV by default: the identity define may be unneeded (N2)");
  assert.match(kept, /var e = process\.env\.NODE_ENV;/, "define {\"process.env.NODE_ENV\": \"process.env.NODE_ENV\"} no longer keeps the expression live (N2)");
  assert.doesNotMatch(kept, /"development"/);
});

test("DENOC-007 tripwire: symlinked file bypasses a path onLoad filter", { skip }, () => {
  const { seen, who } = probe<{ seen: string[]; who: string }>("symlink");
  assert.deepEqual(seen, [], "Bun now hands a symlinked file's link path to a path-filtered onLoad: the deno-local namespace may be unneeded (N12)");
  assert.equal(who, "REAL", "Bun no longer loads a symlinked file by its real path (N12)");
});

test("DENOC-019 tripwire: --no-macros does not cover Bun.build; macros:false does", { skip }, () => {
  const { withoutOption, withOption } = probe<{ withoutOption: { wrote: boolean }; withOption: { success: boolean; wrote: boolean; logs: string[] } }>("macroFlag");
  assert.equal(withoutOption.wrote, true, "Bun now honours --no-macros inside Bun.build: the macros:false option may be redundant, but keep it until verified");
  assert.equal(withOption.wrote, false, "macros:false no longer stops a macro in Bun.build: corpus code could run in the checker");
  assert.equal(withOption.success, false);
  assert.match(withOption.logs.join("\n"), /Macros are disabled/);
});
