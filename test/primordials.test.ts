// BUNK-035: a cell can overwrite any global (`const JSON = 1` becomes a write
// to globalThis.JSON on Bun), so runtime code that runs after cells, on the
// reply, output, display, inspect, input and import paths, must use the
// intrinsics runtime/primordials.mjs captured at load. The guard itself is in
// test/primordials-guard.ts; the fixture cases below prove it fails on the
// mistakes it exists to catch.
import { test } from "node:test";
import assert from "node:assert/strict";
import { bareGlobals, bareGlobalsInFile } from "./primordials-guard.ts";

const RUNTIME = new URL("../runtime/", import.meta.url);

/** Modules on the paths a cell's globals can break, display's dependencies and the Bun import path included. */
const MODULES = [
  "bun-channel.mjs", "frames.mjs", "evaluator.mjs", "bootstrap.mjs", "display.mjs", "introspect.mjs",
  "table.mjs", "table-paging.mjs", "sql.mjs", "chart.mjs", "widget.mjs", "host.mjs", "comm.mjs", "format.mjs",
  "node-hooks.mjs", "checkpoint.mjs",
];

test("BUNK-035: runtime functions on the reply, output, display, inspect and import paths use no bare overwritable globals", () => {
  const found = MODULES.flatMap((m) => bareGlobalsInFile(new URL(m, RUNTIME), m));
  assert.deepEqual(found, [], `use runtime/primordials.mjs instead:\n${found.join("\n")}`);
});

const CASES: { name: string; source: string; flagged: string[] }[] = [
  { name: "bare use inside a function", source: "export function f(x) { return JSON.stringify(x); }", flagged: ["JSON"] },
  { name: "globalThis-qualified use", source: 'import { JSON } from "./primordials.mjs";\nexport const f = (x) => globalThis.JSON.stringify(x);', flagged: ["JSON"] },
  { name: "a block-scoped shadow elsewhere hides nothing", source: "{ const Symbol = 1; }\nexport function f() { return Symbol.iterator; }", flagged: ["Symbol"] },
  { name: "a shadow in a sibling function hides nothing", source: "function a(Math) { return Math; }\nexport function b() { return Math.min(1, 2); }", flagged: ["Math"] },
  { name: "Date, Function and RegExp are guarded", source: "export const f = () => [Date.now(), Function.prototype, RegExp];", flagged: ["Date", "Function", "RegExp"] },
  { name: "an import resolves", source: 'import { JSON } from "./primordials.mjs";\nexport function f(x) { return JSON.stringify(x); }', flagged: [] },
  { name: "a parameter resolves", source: "export function f(JSON) { return JSON.stringify(1); }", flagged: [] },
  { name: "an enclosing declaration resolves", source: "export function f() { const { Map } = globalThis; return () => new Map(); }", flagged: [] },
  { name: "top-level code runs at load and may use globals", source: "const m = new Map();\nexport const parse = JSON.parse.bind(JSON);", flagged: [] },
  { name: "a marked load-time line is allowed", source: "export function f() { return Object.keys({}); } // primordials: load-time", flagged: [] },
];

for (const c of CASES) {
  test(`BUNK-035: guard fixture: ${c.name}`, () => {
    assert.deepEqual(bareGlobals(c.source, "fixture.mjs").map((f) => f.split(" ")[1]), c.flagged);
  });
}

test("BUNK-035: primordials.mjs loads in Node and exposes the captured intrinsics", async () => {
  const primordials: Record<string, unknown> = await import("../runtime/primordials.mjs");
  assert.equal(typeof primordials.jsonStringify, "function");
  assert.equal(typeof primordials.jsonParse, "function");
  for (const name of ["Math", "Date", "Function", "RegExp"]) assert.equal(primordials[name], (globalThis as Record<string, unknown>)[name], name);
});
