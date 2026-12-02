import { test } from "node:test";
import assert from "node:assert/strict";
import { CellSyntaxError, cellImportSpecifiers, EVAL_NAMES_TAG, loadTypeStripper, objectLiteralCandidate, rewriteModuleSyntax, transformCell, transformCellForEval } from "../src/transform.ts";
import { EVAL_NAMES_TAG as RUNTIME_NAMES_TAG } from "../runtime/evaluator.mjs";

await loadTypeStripper("esbuild");

const PRELUDE = "'use strict'; __cdpk.startCell(); await __cdpk.tick();\n";

interface ImportCall {
  specifier: string;
  options: unknown;
}

// Builds an async function from rewritten code, with a fake __cdpk whose
// import() resolves from `modules`, and runs it. `tail` is appended to the
// code (e.g. a return statement reading the bindings).
async function run(code: string, modules: Record<string, unknown>, tail = ""): Promise<{
  result: unknown;
  calls: ImportCall[];
}> {
  const calls: ImportCall[] = [];
  const shim = {
    import: (specifier: string, options?: unknown) => {
      calls.push({ specifier, options });
      return Promise.resolve(modules[specifier]);
    },
    meta: { url: "file:///cell" },
    tick: () => Promise.resolve(),
  };
  const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor as new (
    ...args: string[]
  ) => (shim: unknown) => Promise<unknown>;
  const fn = new AsyncFunction("__cdpk", code + "\n" + tail);
  return { result: await fn(shim), calls };
}

function body(cell: string): string {
  const out = transformCell(cell);
  assert.ok(out.startsWith(PRELUDE));
  return out.slice(PRELUDE.length);
}

test("transformCell prepends the prelude", () => {
  assert.equal(transformCell("1").startsWith(PRELUDE), true);
});

test("default, named, aliased and namespace imports bind correctly", async () => {
  const mod = { default: "D", a: "A", b: "B" };
  const code = rewriteModuleSyntax(
    'import d, { a, b as c } from "m"; import * as ns from "m";',
  );
  const { result, calls } = await run(code, { m: mod }, "return [d, a, c, ns];");
  assert.deepEqual(result, ["D", "A", "B", mod]);
  assert.deepEqual(calls.map((c) => c.specifier), ["m", "m"]);
});

test("string-literal import names are supported", async () => {
  const code = rewriteModuleSyntax('import { "a-b" as ab } from "m";');
  const { result } = await run(code, { m: { "a-b": 5 } }, "return ab;");
  assert.equal(result, 5);
});

test("side-effect import only loads the module", async () => {
  const code = rewriteModuleSyntax('import "side";');
  assert.equal(code.includes("__cdpk.import("), true);
  const { calls } = await run(code, { side: {} });
  assert.deepEqual(calls.map((c) => c.specifier), ["side"]);
});

test("import attributes are passed through", async () => {
  const code = rewriteModuleSyntax('import data from "./x.json" with { type: "json" };');
  const { result, calls } = await run(code, { "./x.json": { default: { k: 1 } } }, "return data;");
  assert.deepEqual(result, { k: 1 });
  assert.deepEqual(calls[0].options, { with: { type: "json" } });
});

test("dynamic import() is rewritten to __cdpk.import(", async () => {
  const code = rewriteModuleSyntax('const m = await import("dyn"); const n = import("dyn2");');
  assert.match(code, /__cdpk\.import\("dyn"\)/);
  assert.doesNotMatch(code, /[^.]\bimport\(/);
  const { result } = await run(code, { dyn: "X", dyn2: "Y" }, "return [m, await n];");
  assert.deepEqual(result, ["X", "Y"]);
});

test("import.meta becomes __cdpk.meta", async () => {
  const code = rewriteModuleSyntax("const u = import.meta.url;");
  assert.match(code, /__cdpk\.meta\.url/);
  const { result } = await run(code, {}, "return u;");
  assert.equal(result, "file:///cell");
});

test("export declarations are stripped to plain declarations", () => {
  assert.equal(rewriteModuleSyntax("export const a = 1;"), "let   a = 1;");
  assert.equal(rewriteModuleSyntax("export function f() {}"), "function f() {}");
  assert.equal(rewriteModuleSyntax("export class K {}"), "class K {}");
});

test("an anonymous export default function or class becomes an expression (#143)", () => {
  assert.equal(rewriteModuleSyntax("export default class {\n}\n[1];"), "(class {\n});\n[1];");
  assert.equal(rewriteModuleSyntax("export default function () {\n}"), "(function () {\n});");
  assert.equal(rewriteModuleSyntax("export default function f() {}"), "function f() {}");
});

test("import x = require() is rejected with a clear error (#143)", () => {
  assert.throws(() => transformCell('import fs = require("node:fs");'), (err: unknown) =>
    err instanceof CellSyntaxError && /import x = require/.test(err.message));
  assert.throws(() => transformCell('export import fs = require("node:fs");'), CellSyntaxError);
  assert.doesNotThrow(() => transformCell('import type fs = require("node:fs");\nlet a: fs.Stats;'));
});

test("export default keeps just the expression", () => {
  assert.equal(rewriteModuleSyntax("export default 1 + 2;"), "1 + 2;");
});

test("export { a } is removed", () => {
  const out = rewriteModuleSyntax("const a = 1; export { a };");
  assert.equal(out, "let   a = 1; ");
});

test("re-exports throw CellSyntaxError", () => {
  for (const src of ['export * from "m";', 'export { a } from "m";', 'export * as ns from "m";']) {
    assert.throws(() => rewriteModuleSyntax(src), (err: unknown) => {
      assert.ok(err instanceof CellSyntaxError, src);
      assert.equal(err.name, "SyntaxError");
      assert.match(err.message, /re-exports/);
      return true;
    }, src);
  }
});

test("TypeScript-only syntax is erased", () => {
  const out = body("interface Foo { a: number }\ntype T = string;\nconst x: number = 1;\nfunction f(a: string): void {}");
  assert.doesNotMatch(out, /interface|type T|: number|: string|: void/);
  assert.match(out, /let +x = 1/);
  assert.match(out, /function f\(a\)/);
});

test("enums are kept as runtime code", async () => {
  const out = body("enum Color { Red, Green }\nColor.Green;");
  const { result } = await run(out.replace(/Color\.Green;\s*$/, ""), {}, "return Color.Green;");
  assert.equal(result, 1);
});

test("angle-bracket assertions fall back to the TS loader", () => {
  const out = body("const s = <string>someValue;");
  assert.doesNotMatch(out, /<string>/);
  assert.match(out, /let +s = someValue/);
});

test("syntax errors throw CellSyntaxError named SyntaxError", () => {
  for (const src of ["const = ;", "let x = (", "foo bar baz"]) {
    assert.throws(() => transformCell(src), (err: unknown) => {
      assert.ok(err instanceof CellSyntaxError, src);
      assert.equal(err.name, "SyntaxError");
      assert.doesNotMatch(err.message, /^Transform failed/);
      return true;
    }, src);
  }
});

test("rewriteModuleSyntax rejects invalid plain JavaScript", () => {
  assert.throws(() => rewriteModuleSyntax("let = ;"), CellSyntaxError);
});

test("top-level await is accepted", () => {
  assert.doesNotThrow(() => transformCell("const v = await Promise.resolve(1);"));
});

test("objectLiteralCandidate wraps brace-led cells without a trailing semicolon", () => {
  assert.equal(objectLiteralCandidate('{ "a": 1 }'), '({ "a": 1 })');
  assert.equal(objectLiteralCandidate('  { a: 1 }\n'), '(  { a: 1 }\n)');
  assert.equal(objectLiteralCandidate("{ a: 1 };"), null);
  assert.equal(objectLiteralCandidate("{ a: 1 }; \n"), null);
  assert.equal(objectLiteralCandidate("1 + 1"), null);
  assert.equal(objectLiteralCandidate("foo({})"), null);
});

test("standard decorators and accessor fields are lowered (#142)", async () => {
  const cell = [
    "function tag(cls: any, ctx: ClassDecoratorContext) { cls.prototype.tag = ctx.name; }",
    "function twice(_: unknown, ctx: ClassAccessorDecoratorContext) { return { init: (v: number) => v * 2 }; }",
    "@tag class A { @twice accessor x = 1; }",
  ].join("\n");
  const out = body(cell);
  assert.doesNotMatch(out, /^\s*@/m);
  const { result } = await run(out.replace(/\n;let __cdpk_settled = await __cdpk\.tick\(\);$/, ""), {}, "return [new A().x, new A().tag];");
  assert.deepEqual(result, [2, "A"]);
});

test("transformCell honours experimentalDecorators from the project config", () => {
  const cell = "function log(t: unknown) {}\nclass A { @log m() {} }";
  // TS legacy decorators compile to a __decorateClass helper call.
  assert.match(transformCell(cell, { experimentalDecorators: true }), /__decorateClass/);
});

// Cells under the inspector's replMode, as the CDP targets run them: each
// in turn, in this process's global scope (#444).
async function replSession(modules: Record<string, unknown>) {
  const { Session } = await import("node:inspector/promises");
  const session = new Session();
  session.connect();
  (globalThis as Record<string, unknown>).__cdpk = {
    import: (specifier: string) => Promise.resolve(modules[specifier]),
    meta: { url: "file:///cell" },
    tick: () => new Promise((resolve) => setTimeout(resolve, 0)),
    startCell: () => {},
  };
  return {
    async cell(code: string): Promise<unknown> {
      const { result, exceptionDetails } = (await session.post("Runtime.evaluate", {
        expression: transformCell(code),
        replMode: true,
        awaitPromise: true,
        returnByValue: true,
      })) as unknown as { result: { value: unknown }; exceptionDetails?: { text: string; exception?: { description?: string } } };
      if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
      return result.value;
    },
    close: () => session.disconnect(),
  };
}

test("const, let and import can redeclare one another's names in later cells (#444)", async () => {
  const s = await replSession({ "./data.ts": { hourly: "H", daily: "D" } });
  try {
    await s.cell("const { hourly } = await import('./data.ts')");
    assert.equal(await s.cell('import { hourly } from "./data.ts";\nhourly'), "H");
    await s.cell("const daily = 1");
    assert.equal(await s.cell("let daily = 2; daily"), 2);
    assert.equal(await s.cell('import { daily } from "./data.ts";\ndaily'), "D");
    assert.equal(await s.cell("export const hourly = 3; hourly"), 3);
    assert.equal(await s.cell("const hourly = 4; hourly"), 4);
  } finally {
    s.close();
  }
});

test("only top-level const becomes let", () => {
  assert.match(body("const a = 1;"), /^let +a = 1;/);
  assert.match(body("export const b = 2;"), /^let +b = 2;/);
  assert.match(body("{ const c = 3; }"), /const c = 3/);
  assert.match(body("for (const d of []) {}"), /for \(const d of/);
});

test("BUNK-012: hoistForEval always ends line 1 with the names tag ([] when empty)", () => {
  const firstLine = (code: string) => transformCellForEval(code).split("\n")[0];
  assert.ok(firstLine("1 + 1").endsWith(`/*${EVAL_NAMES_TAG}[]*/`), firstLine("1 + 1"));
  const line = firstLine("const a = 1; let b; function f() {} class K {} var v = 2; for (var i = 0; i < 1; i++) {}");
  const names = JSON.parse(/\/\*cdpk:names=(\[.*\])\*\/$/.exec(line)![1]);
  assert.deepEqual(names.sort(), ["K", "a", "b", "f", "i", "v"]);
  const cellLine = (code: string) => transformCellForEval(code).split("\n").findIndex((l) => l.includes("marker"));
  assert.equal(cellLine("marker"), 1, "the tag adds no line: the cell still starts on line 2");
});

test("BUNK-012: the transform's names tag is the evaluator's", () => {
  assert.equal(EVAL_NAMES_TAG, RUNTIME_NAMES_TAG);
});

test("DENOC-017 DENOC-016 cellImportSpecifiers lists static, export-from and literal dynamic imports", () => {
  const specs = cellImportSpecifiers([
    'import a from "./a.ts";',
    'import type { T } from "./types.ts";',
    'import cfg from "./c.json" with { type: "json" };',
    'import { m } from "./macro.ts" with { "type": "macro" };',
    'export { x } from "npm:x@1";',
    'export * from "jsr:@std/path";',
    'const d = await import("https://example.com/d.ts");',
    "const e = await import(`node:fs`);",
    "const f = await import(name);",
    'import("./g.ts", { with: { type: "json" } });',
    "const t: number = 1; export default t;",
  ].join("\n"));
  assert.deepEqual(specs, [
    { specifier: "./a.ts" },
    { specifier: "./c.json", attributes: { type: "json" } },
    { specifier: "./macro.ts", attributes: { type: "macro" } },
    { specifier: "npm:x@1" },
    { specifier: "jsr:@std/path" },
    { specifier: "https://example.com/d.ts" },
    { specifier: "node:fs" },
    { specifier: "./g.ts", attributes: { type: "json" } },
  ]);
});

test("DENOC-016 cellImportSpecifiers throws CellSyntaxError on invalid code", () => {
  assert.throws(() => cellImportSpecifiers("import {"), CellSyntaxError);
});
