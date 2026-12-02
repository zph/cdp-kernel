// Bun-side probes for the Bun behaviours the Deno loader relies on (design 0 and 9.2). Run under Bun as
// `bun tripwire.mjs <name>`; prints one JSON observation. test/deno-tripwires.test.ts asserts on it.
import { existsSync, mkdirSync, rmSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ENTRY = "virtual:tripwire-entry";
const NS = "tripwire-src";
const BUILD_BASE = { target: "bun", format: "esm", macros: false, throw: false };

/** One Bun.build over a virtual entry; `onResolve` handles every import the bundler reports. */
async function build(src, { loader = "ts", onResolve, define, sourcemap = "none", path = "/virtual/m.ts" } = {}) {
  const seen = [];
  const out = await Bun.build({
    ...BUILD_BASE,
    entrypoints: [ENTRY],
    sourcemap,
    define,
    plugins: [
      {
        name: "tripwire",
        setup(b) {
          b.onResolve({ filter: new RegExp(`^${ENTRY}$`) }, () => ({ path, namespace: NS }));
          b.onLoad({ filter: /.*/, namespace: NS }, () => ({ contents: src, loader }));
          b.onResolve({ filter: /.*/ }, async (args) => {
            seen.push(args.path);
            if (onResolve) return onResolve(args);
            return { path: args.path, external: true };
          });
        },
      },
    ],
  }).catch((error) => ({ success: false, logs: [error], outputs: [] }));
  const text = out.success ? await out.outputs[0].text() : "";
  return { success: out.success, seen, text, logs: out.logs.map((l) => String(l.message ?? l)) };
}

const scenarios = {
  // P5
  async encoded() {
    const seen = [];
    Bun.plugin({
      name: "p5",
      setup(b) {
        b.onResolve({ filter: /^@cdpk-remote\// }, (a) => {
          seen.push(a.path);
          return { path: decodeURIComponent(a.path.slice("@cdpk-remote/".length, -".js".length)), namespace: "tw-remote" };
        });
        b.onLoad({ filter: /.*/, namespace: "tw-remote" }, (a) => ({ contents: `export const p = ${JSON.stringify(a.path)};`, loader: "js" }));
      },
    });
    const urls = [
      "https://x/noext",
      "https://x/dir/",
      "https://x/a.ts",
      "https://x:8080/a b.ts?x=1#f",
      `https://x/${"long-segment/".repeat(80)}m.ts?q=${"v".repeat(200)}`,
      "https://x/..%2Fup.ts",
    ];
    const results = [];
    for (const url of urls) {
      const spec = `@cdpk-remote/${encodeURIComponent(url)}.js`;
      for (const mode of ["import", "eval"]) {
        try {
          const m = mode === "import" ? await import(spec) : await (0, eval)(`import(${JSON.stringify(spec)})`);
          results.push({ url, mode, ok: m.p === url });
        } catch (error) {
          results.push({ url, mode, ok: false, error: String(error.message).slice(0, 120) });
        }
      }
    }
    return { results, seenCount: seen.length };
  },
  // P6: a load that fails while linking an importer is remembered for the importer and the dependency.
  async failcache() {
    let loads = 0;
    Bun.plugin({
      name: "p6",
      setup(b) {
        b.onResolve({ filter: /^@cdpk-remote\// }, (a) => ({ path: a.path, namespace: "tw-flaky" }));
        b.onLoad({ filter: /.*/, namespace: "tw-flaky" }, () => {
          loads += 1;
          if (loads === 1) throw new Error("offline once");
          return { contents: "export const v = 1;", loader: "js" };
        });
      },
    });
    const dir = mkdtempSync(join(tmpdir(), "tw-p6-"));
    const parent = join(dir, "parent.mjs");
    writeFileSync(parent, `import { v } from "@cdpk-remote/flaky.js"; export const w = v + 1;`);
    const errors = [];
    for (let i = 0; i < 2; i++) {
      try {
        await import(parent);
        errors.push(null);
      } catch (error) {
        errors.push(String(error.message));
      }
    }
    return { loads, errors };
  },
  // R1
  async elision() {
    const r = await build(
      `import {a} from "https://h/a.ts"; import type {T} from "./t.ts"; import {u} from "https://h/unused.ts"; import {S} from "./types.d.ts"; import "https://h/side.js"; const x: S = a; export {x};`,
    );
    return { success: r.success, seen: r.seen, logs: r.logs };
  },
  // R3
  async cjswrap() {
    const src = `var g = typeof exports; this.q = 1; function f() {}`;
    const plain = await build(src);
    const suffixed = await build(`${src}\nexport {};\n`);
    const wraps = (text) => /__commonJS|module\.exports/.test(text);
    return { plainWraps: wraps(plain.text), suffixedWraps: wraps(suffixed.text) };
  },
  // R4
  async freeexports() {
    const src = `globalThis.__t = [typeof exports, typeof module];\nexport {};\n`;
    const run = async (text) => {
      const dir = mkdtempSync(join(tmpdir(), "tw-r4-"));
      const file = join(dir, "m.mjs");
      writeFileSync(file, text);
      await import(file);
      const value = globalThis.__t;
      delete globalThis.__t;
      return value;
    };
    const without = await build(src);
    const withVar = await build(`${src}var exports, module;\n`);
    const conflict = await build(`${src}let exports = 1;\nvar exports, module;\n`);
    return { without: await run(without.text), withVar: await run(withVar.text), conflictSuccess: conflict.success, conflictLogs: conflict.logs };
  },
  // R5
  async asyncerror() {
    const r = await build(`import {a} from "https://h/a.ts"; export {a};`, {
      onResolve: async (args) => {
        await new Promise((resolve) => setTimeout(resolve, 2));
        throw new TypeError(`cannot load ${args.path}: offline`);
      },
    });
    return { success: r.success, logs: r.logs };
  },
  // P8
  async sourcemap() {
    const path = "/proj/dir/helper.ts";
    const src = `export function boom(x: number) {\n  throw new Error("b" + x);\n}\nexport {};\n`;
    const r = await build(src, { sourcemap: "inline", path });
    const match = /sourceMappingURL=data:application\/json;base64,([^\s]*)/.exec(r.text);
    const map = JSON.parse(Buffer.from(match[1], "base64").toString());
    const originalSources = [...map.sources];
    map.sources = [path];
    const fixed = r.text.replace(match[1], Buffer.from(JSON.stringify(map)).toString("base64"));
    Bun.plugin({
      name: "p8",
      setup(b) {
        b.onResolve({ filter: /^@cdpk-remote\/sm\.js$/ }, (a) => ({ path: "sm", namespace: "tw-sm" }));
        b.onLoad({ filter: /.*/, namespace: "tw-sm" }, () => ({ contents: fixed, loader: "js" }));
      },
    });
    const m = await import("@cdpk-remote/sm.js");
    let stackLine = "";
    try {
      m.boom(1);
    } catch (error) {
      stackLine = error.stack.split("\n")[1] ?? "";
    }
    return { originalSources, stackLine };
  },
  // DENOC-019
  async macro() {
    const dir = mkdtempSync(join(tmpdir(), "tw-macro-"));
    const sentinel = join(dir, "ran");
    writeFileSync(join(dir, "m.ts"), `import { writeFileSync } from "node:fs"; export function m() { writeFileSync(${JSON.stringify(sentinel)}, "x"); return 1; }`);
    const quoted = await build(`import { m } from "${join(dir, "m.ts")}" with { "type": "macro" }; export const v = m();`);
    const bare = await build(`import { m } from "${join(dir, "m.ts")}" with { type: "macro" }; export const v = m();`);
    return { quotedSuccess: quoted.success, bareSuccess: bare.success, sentinel: await Bun.file(sentinel).exists() };
  },
  // N2
  async nodeenv() {
    const src = `export const e = process.env.NODE_ENV; export const same = process.env.NODE_ENV === "production";\n`;
    const plain = await build(src);
    const kept = await build(src, { define: { "process.env.NODE_ENV": "process.env.NODE_ENV" } });
    return { plain: plain.text, kept: kept.text };
  },
  // N12
  async symlink() {
    const base = mkdtempSync(join(tmpdir(), "tw-sym-"));
    const real = realpathSync(base);
    mkdirSync(join(real, "proj"), { recursive: true });
    mkdirSync(join(real, "shared"), { recursive: true });
    writeFileSync(join(real, "shared", "a.ts"), `export const who = "REAL";`);
    symlinkSync(join(real, "shared"), join(real, "proj", "lib"));
    const seen = [];
    Bun.plugin({
      name: "p12",
      setup(b) {
        b.onLoad({ filter: new RegExp(`^${RegExp.escape(`${join(real, "proj")}/`)}`) }, (a) => {
          seen.push(a.path);
          return { contents: `export const who = "SNAPSHOT";`, loader: "js" };
        });
      },
    });
    const viaLink = await import(join(real, "proj", "lib", "a.ts"));
    return { seen, who: viaLink.who };
  },
  // DENOC-019: with --no-macros, only the Bun.build option macros:false stops a macro import in a build.
  async macroFlag() {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "tw-macro-")));
    const macroPath = join(dir, "mac.ts");
    const sentinel = join(dir, "ran.txt");
    writeFileSync(macroPath, `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(sentinel)}, "ran");\nexport function m() { return 1; }\n`);
    const src = `import { m } from ${JSON.stringify(macroPath)} with { type: "macro" };\nconsole.log(m());\n`;
    const run = async (macros) => {
      const config = {
        entrypoints: [ENTRY],
        target: "bun",
        format: "esm",
        throw: false,
        plugins: [
          {
            name: "tripwire-macro",
            setup(b) {
              b.onResolve({ filter: new RegExp(`^${ENTRY}$`) }, () => ({ path: "/virtual/e.ts", namespace: NS }));
              b.onLoad({ filter: /.*/, namespace: NS }, () => ({ contents: src, loader: "ts" }));
            },
          },
        ],
      };
      if (macros !== undefined) config.macros = macros;
      const out = await Bun.build(config);
      const wrote = existsSync(sentinel);
      rmSync(sentinel, { force: true });
      return { success: out.success, wrote, logs: out.logs.map((l) => String(l.message ?? l)) };
    };
    const withoutOption = await run(undefined);
    const withOption = await run(false);
    rmSync(dir, { recursive: true, force: true });
    return { withoutOption, withOption };
  },
};

const name = process.argv[2];
if (!(name in scenarios)) {
  console.error(`unknown tripwire ${name}`);
  process.exit(2);
}
console.log(JSON.stringify(await scenarios[name]()));
