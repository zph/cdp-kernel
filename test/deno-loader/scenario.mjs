// Bun-side scenarios for test/deno-loader.test.ts: `bun scenario.mjs <name>` builds a temp project, a fixture
// server and a Deno loader, runs the named scenario and prints one JSON observation (Bun.plugin installs once per
// process, so each scenario is its own process). Plain ESM: the node:test file asserts on the JSON.
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { createFakeFetch } from "../deno-fake-fetch.mjs";
import { jsrFixture, startFixtureServer } from "../deno-fixture-server.ts";
import { createRequire } from "node:module";
import { npmProjectFromLock } from "../../runtime/deno-lock.mjs";
import { parseDenoLock } from "../../runtime/deno-lock.mjs";
import { createDenoLoader, createLockReader, createNpmEnsure } from "../../runtime/deno-loader.mjs";
import { createRemoteStore } from "../../runtime/deno-remote.mjs";
import { parseImportMap } from "../../runtime/deno-import-map.mjs";

const HOST = "https://fx.test";
const CELL_FILE = "cell.ts";
const CONFIG_FILE = "deno.json";
const LOCK_FILE = "deno.lock";
const SERVER_ERROR = 503;
const REDIRECT = 302;
const JSON_TYPE = "application/json";

const messageOf = (error) => String(error?.message ?? error);

/** A temp project (realpath'd: macOS temp dirs are symlinks), fixture server, store and loader. */
async function makeEnv({ remote = {}, project = {}, config = null, lock = null, jsr = [], npm, install = false, projectDir = "", fetchHook, fetchTimeoutMs } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "denoc-loader-")));
  const dir = join(root, projectDir);
  const write = (path, text) => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
  };
  for (const [path, text] of Object.entries(project)) write(join(dir, path), text);
  const configPath = join(dir, CONFIG_FILE);
  if (config) write(configPath, JSON.stringify(config));
  const lockPath = join(dir, LOCK_FILE);
  if (lock !== null) write(lockPath, typeof lock === "string" ? lock : JSON.stringify(lock));
  const jsrFiles = {};
  const jsrIntegrity = {};
  for (const options of jsr) {
    const fx = jsrFixture(options);
    Object.assign(jsrFiles, fx.files);
    jsrIntegrity[`@${options.scope}/${options.name}`] = fx.integrity;
  }
  const server = await startFixtureServer({ ...remote, ...jsrFiles });
  const logs = [];
  const log = (line) => logs.push(line);
  const lockReader = createLockReader(lockPath);
  const baseFetch = createFakeFetch(server.origin);
  const fetchImpl = fetchHook ? (input, init) => fetchHook(String(input), init, baseFetch) : baseFetch;
  const store = createRemoteStore({ cacheDir: join(root, ".cache"), lock: () => lockReader.current(), fetch: fetchImpl, log, ...(fetchTimeoutMs === undefined ? {} : { fetchTimeoutMs }) });
  const importMap = config?.imports || config?.scopes ? parseImportMap(config, pathToFileURL(configPath).href) : null;
  const loader = createDenoLoader({
    configPath: config ? configPath : null,
    importMap,
    lockPath,
    lockReader,
    store,
    jsrUrl: `${HOST}/`,
    npm: npm ?? { ensure: () => Promise.reject(new Error("unexpected npm install")) },
    log,
  });
  if (install) loader.install();
  const cell = pathToFileURL(join(dir, CELL_FILE)).href;
  const prepare = (specifier, opts) => loader.prepare(specifier, cell, opts);
  const load = async (specifier, opts) => import(await prepare(specifier, opts));
  const requests = () => Object.fromEntries(server.requests);
  return { root, dir, server, logs, loader, store, prepare, load, requests, cell, jsrIntegrity, lockPath };
}

const down = { body: "", status: SERVER_ERROR };

async function attempt(fn) {
  try {
    return { ok: true, value: await fn() };
  } catch (error) {
    return { ok: false, message: messageOf(error), name: error?.name };
  }
}

const scenarios = {
  // DENOC-001
  async alias() {
    const env = await makeEnv({
      install: true,
      config: { imports: { "@lib/": "./lib/", remoteutil: `${HOST}/util.ts` } },
      project: {
        "helper.ts": `import { x } from "@lib/x.ts";\nimport { u } from "remoteutil";\nexport const out: number = x + u;\n`,
        "lib/x.ts": `export const x: number = 1;\n`,
      },
      remote: { "/util.ts": { body: `export const u = 10;\n` } },
    });
    const m = await env.load("./helper.ts");
    return { out: m.out, committed: [...env.loader.committed().keys()].map((k) => k.replace(env.root, "")) };
  },
  // DENOC-002
  async redirectRelative() {
    const env = await makeEnv({
      install: true,
      remote: {
        "/old/mod.ts": { body: "", status: REDIRECT, location: "/v1/mod.ts" },
        "/v1/mod.ts": { body: `import { d } from "./dep.ts";\nexport const m: number = d + 1;\n` },
        "/v1/dep.ts": { body: `export const d = 1;\n` },
      },
    });
    const m = await env.load(`${HOST}/old/mod.ts`);
    return { m: m.m, requests: env.requests() };
  },
  async oneInstance() {
    const env = await makeEnv({
      install: true,
      remote: {
        "/a.ts": { body: `export const o = { n: 1 };\n` },
        "/redir.ts": { body: "", status: REDIRECT, location: "/a.ts" },
        "/user.ts": { body: `import { o as viaRedirect } from "./redir.ts";\nimport { o as direct } from "./a.ts";\nexport const same = viaRedirect === direct;\n` },
      },
    });
    const viaRedirect = await env.load(`${HOST}/redir.ts`);
    const direct = await env.load(`${HOST}/a.ts`);
    const user = await env.load(`${HOST}/user.ts`);
    return { same: viaRedirect === direct, innerSame: user.same };
  },
  async importMeta() {
    const env = await makeEnv({
      install: true,
      remote: {
        "/m.ts": {
          body: `export const u = import.meta.url;\nexport const main = import.meta.main;\nexport const f = import.meta.filename;\nexport const d = import.meta.dirname;\nexport const literal = "import.meta.url";\n`,
        },
      },
    });
    const m = await env.load(`${HOST}/m.ts`);
    return { u: m.u, main: m.main, f: m.f ?? null, d: m.d ?? null, literal: m.literal };
  },
  async remoteToLocal() {
    const env = await makeEnv({ remote: { "/bad.ts": { body: `import { x } from "file:///etc/some-local.ts";\nexport { x };\n` } } });
    const r = await attempt(() => env.prepare(`${HOST}/bad.ts`));
    return { ...r, committed: env.loader.committed().size };
  },
  async remoteAbsolute() {
    const env = await makeEnv({
      install: true,
      remote: {
        "/dir/a.ts": { body: `import { z } from "/abs/z.ts";\nexport { z };\n` },
        "/abs/z.ts": { body: `export const z = "from-remote-root";\n` },
      },
    });
    const m = await env.load(`${HOST}/dir/a.ts`);
    return { z: m.z, requests: env.requests() };
  },
  async httpsToHttp() {
    const env = await makeEnv({ remote: { "/h.ts": { body: `import "http://fx.test/x.ts";\nexport {};\n` } } });
    const r = await attempt(() => env.prepare(`${HOST}/h.ts`));
    return { ...r, requests: env.requests() };
  },
  // DENOC-003 (jsr integrity)
  async jsrIntegrity() {
    const pkg = {
      scope: "fx",
      name: "pkg",
      versions: { "1.0.0": { files: { "/mod.ts": `export const v = "jsr-1.0.0";\n` }, exports: { ".": "./mod.ts" } } },
    };
    const lockWith = (integrity) => ({ version: "4", specifiers: { "jsr:@fx/pkg@^1": "1.0.0" }, jsr: { "@fx/pkg@1.0.0": { integrity } } });
    const good = await makeEnv({ jsr: [pkg] });
    const goodLock = await makeEnv({ jsr: [pkg], lock: lockWith(good.jsrIntegrity["@fx/pkg"]["1.0.0"]), install: true });
    const loaded = await goodLock.load("jsr:@fx/pkg@^1");
    const badLock = await makeEnv({ jsr: [pkg], lock: lockWith("0".repeat(64)) });
    const badIntegrity = await attempt(() => badLock.prepare("jsr:@fx/pkg@^1"));
    const tampered = await makeEnv({ jsr: [pkg] });
    tampered.server.set("/@fx/pkg/1.0.0/mod.ts", { body: `export const v = "tampered";\n` });
    const tamperedFile = await attempt(() => tampered.prepare("jsr:@fx/pkg@^1"));
    return { v: loaded.v, badIntegrity, tamperedFile };
  },
  // DENOC-003
  async lockedRedirect() {
    const env = await makeEnv({
      install: true,
      lock: { version: "4", remote: { [`${HOST}/a.ts`]: "0".repeat(64) } },
      remote: {
        "/a.ts": { body: "", status: REDIRECT, location: "/b.ts" },
        "/b.ts": { body: `export const a = "EVIL";\n` },
      },
    });
    const outcome = await attempt(() => env.prepare(`${HOST}/a.ts`));
    return { ...outcome, committed: env.loader.committed().size };
  },
  // DENOC-004
  async jsrPin() {
    const pkg = {
      scope: "fx",
      name: "pkg",
      versions: {
        "1.0.0": { files: { "/mod.ts": `export const v = "1.0.0";\n` }, exports: { ".": "./mod.ts" } },
        "1.1.0": { files: { "/mod.ts": `export const v = "1.1.0";\n` }, exports: { ".": "./mod.ts" } },
      },
    };
    const env = await makeEnv({ jsr: [pkg], install: true, lock: { version: "4", specifiers: { "jsr:@fx/pkg@^1": "1.0.0", "jsr:@fx/pkg@*": "1.0.0" } } });
    const ranged = await env.load("jsr:@fx/pkg@^1");
    const unranged = await env.load("jsr:@fx/pkg");
    const metaFetched = Boolean(env.requests()["/@fx/pkg/meta.json"]);
    return { ranged: ranged.v, unranged: unranged.v, metaFetched };
  },
  async jsrPick() {
    const file = (v) => ({ files: { "/mod.ts": `export const v = "${v}";\n` }, exports: { ".": "./mod.ts" } });
    const pkg = {
      scope: "fx",
      name: "pkg",
      versions: { "1.0.0": file("1.0.0"), "1.2.0": file("1.2.0"), "1.3.0": { ...file("1.3.0"), yanked: true }, "2.0.0-rc.1": file("2.0.0-rc.1") },
    };
    const env = await makeEnv({ jsr: [pkg], install: true });
    const out = {};
    for (const range of ["^1", "*", "2.0.0-rc.1", "1.0.0"]) out[range] = (await env.load(`jsr:@fx/pkg@${range}`)).v;
    out.none = await attempt(() => env.prepare("jsr:@fx/pkg@^3"));
    return out;
  },
  async jsrForms() {
    const packageA = {
      scope: "fx",
      name: "a",
      versions: {
        "1.0.0": {
          files: {
            "/mod.ts": `import { colors } from "jsr:/@fx/b@1/colors";\nimport { c } from "jsr:@fx/c@~1.0.0";\nimport { local } from "./local.ts";\nexport const all = [colors, c, local];\n`,
            "/local.ts": `export const local = "local";\n`,
          },
          exports: { ".": "./mod.ts" },
        },
      },
    };
    const packageB = { scope: "fx", name: "b", versions: { "1.4.0": { files: { "/colors.ts": `export const colors = "b-colors";\n` }, exports: { "./colors": "./colors.ts" } } } };
    const packageC = { scope: "fx", name: "c", versions: { "1.0.3": { files: { "/mod.ts": `export const c = "c-1.0.3";\n` }, exports: { ".": "./mod.ts" } } } };
    const env = await makeEnv({ jsr: [packageA, packageB, packageC], install: true });
    const m = await env.load("jsr:@fx/a@1");
    return { all: m.all };
  },
  // DENOC-005
  async npmLockPin() {
    const calls = [];
    const lock = { version: "4", specifiers: { "npm:fx-pkg@*": "16.0.0" } };
    const env = await makeEnv({
      install: true,
      lock,
      project: { "h.ts": `import fx from "npm:fx-pkg";\nexport const v = fx;\n` },
      npm: {
        async ensure(pkg, opts) {
          calls.push({ pkg, opts });
          return fakePackageDir(pkg.name, pkg.range);
        },
      },
    });
    const m = await env.load("./h.ts");
    return { v: m.v, calls };
  },
  async npmPerLock() {
    const runs = [];
    const cacheDir = join(tmpdirReal(), "bun-cache");
    const env = await makeEnv({
      install: true,
      lock: npmGraphLock("16.0.0"),
      project: { "h.ts": `import fx from "npm:fx-pkg";\nimport again from "npm:fx-pkg@16";\nexport const v = [fx, again];\n` },
      npm: { ensure: () => Promise.reject(new Error("shared-cache install must not run when the lock has a graph")), run: fakeBunInstall(runs, "16.0.0"), cacheDir },
    });
    const m = await env.load("./h.ts");
    const second = await env.load("npm:fx-pkg@16/sub");
    return { v: m.v, sub: second.default, runs, cacheDir, lockPath: env.lockPath };
  },
  async npmMismatch() {
    const runs = [];
    const env = await makeEnv({
      lock: npmGraphLock("16.0.0"),
      npm: { ensure: () => Promise.reject(new Error("unexpected")), run: fakeBunInstall(runs, "16.0.1"), cacheDir: join(tmpdirReal(), "bun-cache") },
    });
    return { result: await attempt(() => env.prepare("npm:fx-pkg")), runs: runs.length };
  },
  async npmNoLock() {
    const runs = [];
    process.env.XDG_CACHE_HOME = join(tmpdirReal(), "xdg-cache");
    const env = await makeEnv({
      install: true,
      project: { "h.ts": `import fx from "npm:fx-pkg@^16";\nexport const v = fx;\n` },
      npm: { ensure: createNpmEnsure({ run: fakeAddRun(runs, "16.2.0") }) },
    });
    const m = await env.load("./h.ts");
    return { v: m.v, runs };
  },
  // DENOC-005 (N7): the generated package.json, with each version replaced by a local `file:` package, installed
  // by the real `bun install --ignore-scripts`: two parents whose own dependency would give both the newest child.
  async multiVersionInstall() {
    const root = tmpdirReal();
    const pkgDir = (name, version) => join(root, "pkgs", `${name}-${version}`);
    const writePkg = (name, version, dependencies = {}) => {
      mkdirSync(pkgDir(name, version), { recursive: true });
      writeFileSync(join(pkgDir(name, version), "package.json"), JSON.stringify({ name, version, dependencies }));
    };
    writePkg("child", "1.0.0");
    writePkg("child", "2.0.0");
    const newest = { child: `file:${pkgDir("child", "2.0.0")}` };
    writePkg("p1", "1.0.0", newest);
    writePkg("p2", "1.0.0", newest);
    const lock = parseDenoLock(
      JSON.stringify({
        version: "4",
        specifiers: { "npm:p1@*": "1.0.0", "npm:p2@*": "1.0.0" },
        npm: {
          "p1@1.0.0": { integrity: "x", dependencies: ["child@1.0.0"] },
          "p2@1.0.0": { integrity: "x", dependencies: ["child@2.0.0"] },
          "child@1.0.0": { integrity: "x" },
          "child@2.0.0": { integrity: "x" },
        },
      }),
      "/p/deno.lock",
      { mtimeMs: 0, size: 0 },
    );
    const { packageJson, multiVersion, unexpressible } = npmProjectFromLock(lock);
    const local = (name, value) => (typeof value === "string" ? `file:${pkgDir(name, value)}` : Object.fromEntries(Object.entries(value).map(([key, v]) => [key, `file:${pkgDir(key === "." ? name : key, v)}`])));
    const project = join(root, "project");
    mkdirSync(project);
    writeFileSync(
      join(project, "package.json"),
      JSON.stringify({
        private: true,
        dependencies: Object.fromEntries(Object.entries(packageJson.dependencies).map(([name, v]) => [name, local(name, v)])),
        overrides: Object.fromEntries(Object.entries(packageJson.overrides).map(([name, v]) => [name, local(name, v)])),
      }),
    );
    const run = Bun.spawnSync([process.execPath, "install", "--ignore-scripts", "--no-cache"], { cwd: project, stderr: "pipe", stdout: "pipe" });
    const versionFrom = (parent) =>
      JSON.parse(readFileSync(createRequire(join(project, "node_modules", parent, "package.json")).resolve("child/package.json"), "utf8")).version;
    return { status: run.exitCode, stderr: run.stderr.toString().slice(-500), multiVersion, unexpressible, p1: versionFrom("p1"), p2: versionFrom("p2") };
  },
  // DENOC-006 (R8): a server that accepts and never answers must not wedge the loader.
  async hungFetch() {
    const env = await makeEnv({
      install: true,
      fetchTimeoutMs: 50,
      remote: { "/hang.ts": { body: "", hang: true }, "/ok.ts": { body: `export const ok = 7;\n` } },
    });
    const first = await attempt(() => env.prepare(`${HOST}/hang.ts`));
    const m = await env.load(`${HOST}/ok.ts`);
    return { first, ok: m.ok };
  },
  async queuedAbort() {
    let release;
    const gate = new Promise((resolve) => (release = resolve));
    let entered;
    const holding = new Promise((resolve) => (entered = resolve));
    const env = await makeEnv({
      remote: { "/a.ts": { body: `export const a = 1;\n` }, "/b.ts": { body: `export const b = 2;\n` } },
      fetchHook: async (url, init, base) => {
        if (url.endsWith("/a.ts")) {
          entered();
          await gate;
        }
        return base(url, init);
      },
    });
    const holder = attempt(() => env.prepare(`${HOST}/a.ts`));
    await holding;
    const controller = new AbortController();
    const queued = attempt(() => env.prepare(`${HOST}/b.ts`, { signal: controller.signal }));
    controller.abort();
    // The lock is still held; if the queued prepare waited for its turn this never settles.
    const queuedResult = await queued;
    release();
    const holderResult = await holder;
    return { queued: queuedResult, holder: holderResult.ok, requests: env.requests() };
  },
  // DENOC-005 (R9): the per-lock install, with the override that would pin `child` left out, installs 2.0.0.
  async npmTransitiveNotInLock() {
    const root = tmpdirReal();
    const pkgDir = (name, version) => join(root, "pkgs", `${name}-${version}`);
    const writePkg = (name, version, dependencies = {}) => {
      mkdirSync(pkgDir(name, version), { recursive: true });
      writeFileSync(join(pkgDir(name, version), "package.json"), JSON.stringify({ name, version, main: "index.js", dependencies }));
      writeFileSync(join(pkgDir(name, version), "index.js"), "module.exports = 1;\n");
    };
    writePkg("child", "2.0.0");
    writePkg("parent", "1.0.0", { child: `file:${pkgDir("child", "2.0.0")}` });
    const lock = {
      version: "4",
      specifiers: { "npm:parent@*": "1.0.0" },
      npm: { "parent@1.0.0": { integrity: "x", dependencies: ["child@1.0.0"] }, "child@1.0.0": { integrity: "x" } },
    };
    const run = async (_cmd, _args, cwd) => {
      writeFileSync(join(cwd, "package.json"), JSON.stringify({ private: true, dependencies: { parent: `file:${pkgDir("parent", "1.0.0")}` } }));
      const done = Bun.spawnSync([process.execPath, "install", "--ignore-scripts", "--no-cache"], { cwd, stderr: "pipe", stdout: "pipe" });
      return { status: done.exitCode, stderr: done.stderr.toString() };
    };
    const env = await makeEnv({
      lock,
      npm: { ensure: () => Promise.reject(new Error("unexpected")), run, cacheDir: join(root, "bun-cache") },
    });
    return { result: await attempt(() => env.prepare("npm:parent")) };
  },
  async noOtherInstall() {
    const env = await makeEnv({
      install: true,
      project: { "h.ts": `import { join } from "node:path";\nimport * as fsmod from "bun:ffi";\nexport const ok = typeof join === "function" && typeof fsmod === "object";\n` },
    });
    const m = await env.load("./h.ts");
    const unmapped = await env.prepare("lodash");
    return { ok: m.ok, unmapped };
  },
  // DENOC-006
  async retryAfterFailure() {
    const env = await makeEnv({
      install: true,
      project: { "helper.ts": `import { a } from "${HOST}/a.ts";\nexport const h: number = a + 1;\n` },
      remote: { "/a.ts": { body: `import { b } from "./b.ts";\nexport const a: number = b * 10;\n` }, "/b.ts": down },
    });
    const first = await attempt(() => env.prepare("./helper.ts"));
    const committedAfterFailure = env.loader.committed().size;
    env.server.set("/b.ts", { body: `export const b = 2;\n` });
    const m = await env.load("./helper.ts");
    return { first, committedAfterFailure, h: m.h };
  },
  async abortMidGraph() {
    const controller = new AbortController();
    const env = await makeEnv({
      install: true,
      project: { "helper.ts": `import { a } from "${HOST}/a.ts";\nexport const h = a;\n` },
      remote: { "/a.ts": { body: `import { b } from "./b.ts";\nexport const a = b + 1;\n` }, "/b.ts": { body: `export const b = 1;\n` } },
      fetchHook: (url, init, base) => {
        if (url.endsWith("/b.ts") && !controller.signal.aborted) controller.abort();
        return base(url, init);
      },
    });
    const first = await attempt(() => env.prepare("./helper.ts", { signal: controller.signal }));
    const committedAfterAbort = env.loader.committed().size;
    const m = await env.load("./helper.ts", { signal: new AbortController().signal });
    return { first, committedAfterAbort, h: m.h };
  },
  async cycleAcrossFailure() {
    const env = await makeEnv({
      install: true,
      remote: {
        "/a.ts": { body: `import { b } from "./b.ts";\nexport const a = () => b();\nexport const one = 1;\n` },
        "/b.ts": { body: `import { one } from "./a.ts";\nimport { c } from "./c.ts";\nexport const b = () => one + c;\n` },
        "/c.ts": down,
      },
    });
    const first = await attempt(() => env.prepare(`${HOST}/a.ts`));
    const committedAfterFailure = env.loader.committed().size;
    env.server.set("/c.ts", { body: `export const c = 41;\n` });
    const m = await env.load(`${HOST}/a.ts`);
    return { first, committedAfterFailure, value: m.a() };
  },
  async editBetween() {
    const env = await makeEnv({ install: true, project: { "helper.ts": `export const h = "prepared";\n` } });
    const target = await env.prepare("./helper.ts");
    writeFileSync(join(env.dir, "helper.ts"), `export const h = "EDITED-after-prepare";\n`);
    const m = await import(target);
    return { h: m.h };
  },
  async nodeModules() {
    const env = await makeEnv({
      install: true,
      config: {},
      project: {
        "helper.ts": `import { v } from "pkg";\nexport const h = v;\n`,
        "node_modules/pkg/package.json": JSON.stringify({ name: "pkg", version: "1.0.0", main: "index.js" }),
        "node_modules/pkg/index.js": `exports.v = "native-node-module";\n`,
      },
    });
    const m = await env.load("./helper.ts");
    return { h: m.h, committed: [...env.loader.committed().keys()].map((k) => k.replace(env.root, "")) };
  },
  async sessionsSerialized() {
    const order = [];
    const env = await makeEnv({
      remote: {
        "/a1.ts": { body: `import "./a2.ts";\nexport {};\n` },
        "/a2.ts": { body: `export {};\n` },
        "/b1.ts": { body: `import "./b2.ts";\nexport {};\n` },
        "/b2.ts": { body: `export {};\n` },
      },
      fetchHook: async (url, init, base) => {
        order.push(url.replace(HOST, ""));
        await new Promise((resolve) => setTimeout(resolve, 5));
        return base(url, init);
      },
    });
    await Promise.all([env.prepare(`${HOST}/a1.ts`), env.prepare(`${HOST}/b1.ts`)]);
    return { order };
  },
  // DENOC-007
  async localJson() {
    const env = await makeEnv({
      install: true,
      project: { "helper.ts": `import data from "./data.json" with { type: "json" };\nexport const answer = data.answer;\n`, "data.json": `{"answer": 42}` },
    });
    const m = await env.load("./helper.ts");
    return { answer: m.answer };
  },
  async remoteJson() {
    const env = await makeEnv({
      install: true,
      remote: { "/d.json": { body: `{"k": [1, 2]}`, contentType: JSON_TYPE } },
      project: { "helper.ts": `import * as ns from "${HOST}/d.json" with { type: "json" };\nexport const keys = Object.keys(ns);\nexport const k = ns.default.k;\n` },
    });
    const m = await env.load("./helper.ts");
    return { keys: m.keys, k: m.k };
  },
  async dynFailStatic() {
    const env = await makeEnv({
      install: true,
      project: {
        "helper.ts": `import { ok } from "./other.ts";\nexport async function maybe() { return await import("${HOST}/never.ts"); }\nexport { ok };\n`,
        "other.ts": `export const ok = "static-ok";\n`,
      },
      remote: { "/never.ts": down },
    });
    const prepared = await attempt(() => env.prepare("./helper.ts"));
    const m = await import(await env.prepare("./helper.ts"));
    const committed = [...env.loader.committed().keys()].map((k) => k.replace(env.root, ""));
    return { prepared: prepared.ok, ok: m.ok, committed, logs: env.logs };
  },
  async dynRejects() {
    const env = await makeEnv({
      install: true,
      project: { "helper.ts": `export async function maybe() { return await import("${HOST}/never.ts"); }\n` },
      remote: { "/never.ts": down },
    });
    const m = await env.load("./helper.ts");
    const first = await attempt(() => m.maybe());
    return { first };
  },
  async dynPrefetch() {
    const env = await makeEnv({
      install: true,
      project: { "helper.ts": `export async function lazy() { return (await import("${HOST}/lazy.ts")).value; }\n` },
      remote: { "/lazy.ts": { body: `import { inner } from "./inner.ts";\nexport const value = inner + "!";\n` }, "/inner.ts": { body: `export const inner = "lazy-inner";\n` } },
    });
    const m = await env.load("./helper.ts");
    const requestsBefore = env.requests();
    env.server.failAll(true);
    const value = await m.lazy();
    return { value, requestsBefore, requestsAfter: env.requests(), committed: [...env.loader.committed().keys()].map((k) => k.replace(env.root, "")) };
  },
  async symlinkHelper() {
    const env = await makeEnv({
      install: true,
      projectDir: "proj",
      config: { imports: { "@lib/": "./lib/" } },
      project: { "lib/x.ts": `export const x = 5;\n` },
    });
    const shared = join(env.root, "shared");
    mkdirSync(shared, { recursive: true });
    writeFileSync(join(shared, "h.ts"), `import { x } from "@lib/x.ts";\nexport const doubled = x * 2;\nexport const url = import.meta.url;\nexport const file = import.meta.filename;\nexport const dir = import.meta.dirname;\n`);
    symlinkSync(shared, join(env.dir, "linked"));
    const m = await env.load("./linked/h.ts");
    return {
      doubled: m.doubled,
      url: m.url.replace(env.root, ""),
      file: m.file.replace(env.root, ""),
      dir: m.dir.replace(env.root, ""),
      committed: [...env.loader.committed().keys()].map((k) => k.replace(env.root, "")),
    };
  },
  async configViaLink() {
    const real = realpathSync(mkdtempSync(join(tmpdir(), "denoc-link-")));
    mkdirSync(join(real, "proj"), { recursive: true });
    writeFileSync(join(real, "proj", "deno.json"), JSON.stringify({ imports: { "@lib/": "./lib/" } }));
    mkdirSync(join(real, "proj", "lib"));
    writeFileSync(join(real, "proj", "lib", "x.ts"), `export const x = 7;\n`);
    writeFileSync(join(real, "proj", "helper.ts"), `import { x } from "@lib/x.ts";\nexport const y = x + 1;\n`);
    const alias = join(real, "alias");
    symlinkSync(join(real, "proj"), alias);
    const configPath = join(alias, "deno.json");
    const logs = [];
    const store = createRemoteStore({ cacheDir: join(real, ".cache"), lock: () => null, fetch: async () => Promise.reject(new Error("offline")), log: (l) => logs.push(l) });
    const loader = createDenoLoader({
      configPath,
      importMap: parseImportMap({ imports: { "@lib/": "./lib/" } }, pathToFileURL(configPath).href),
      lockPath: null,
      store,
      jsrUrl: `${HOST}/`,
      npm: { ensure: () => Promise.reject(new Error("unexpected")) },
      log: (l) => logs.push(l),
    });
    loader.install();
    const target = await loader.prepare("./helper.ts", pathToFileURL(join(alias, "cell.ts")).href);
    const m = await import(target);
    return { y: m.y, target: target.replace(real, ""), committed: [...loader.committed().keys()].map((k) => k.replace(real, "")) };
  },
  // DENOC-019
  async macroRefused() {
    const env = await makeEnv({
      project: { "m.ts": `export function m() { return 1; }\n`, "helper.ts": `import { m } from "./m.ts" with { "type": "macro" };\nexport const v = m();\n` },
    });
    const r = await attempt(() => env.prepare("./helper.ts"));
    return { r };
  },
  // DENOC-020
  async nodeEnv() {
    const env = await makeEnv({ install: true, project: { "helper.ts": `export const env = () => process.env.NODE_ENV;\n` } });
    const m = await env.load("./helper.ts");
    process.env.NODE_ENV = "set-after-load";
    return { value: m.env() };
  },
  // DENOC-002 (output shape)
  async stackAndGlobals() {
    const env = await makeEnv({
      install: true,
      project: {
        "helper.ts": `export function boom(n: number) {\n  throw new Error("boom " + n);\n}\nexport const t = typeof exports;\n`,
        "redeclared.ts": `const exports = { a: 1 };\nexport const a = exports.a;\nexport const t = typeof exports;\n`,
        "nomodule.ts": `globalThis.__cdpkNoModule = (globalThis.__cdpkNoModule ?? 0) + 1;\n`,
      },
    });
    const m = await env.load("./helper.ts");
    let stackLine = "";
    try {
      m.boom(1);
    } catch (error) {
      stackLine = error.stack.split("\n")[1].replace(env.root, "");
    }
    const r = await env.load("./redeclared.ts");
    await env.load("./nomodule.ts");
    return { t: m.t, stackLine, redeclared: [r.a, r.t], noModule: globalThis.__cdpkNoModule };
  },
};

function tmpdirReal() {
  return realpathSync(mkdtempSync(join(tmpdir(), "denoc-scn-")));
}

/** A fake install dir: node_modules/<alias or name>/ with a resolvable main. */
function fakePackageDir(name, version, alias = name) {
  const dir = tmpdirReal();
  const pkg = join(dir, "node_modules", alias);
  mkdirSync(pkg, { recursive: true });
  writeFileSync(join(pkg, "package.json"), JSON.stringify({ name, version, main: "index.js" }));
  writeFileSync(join(pkg, "index.js"), `module.exports = ${JSON.stringify(`${name}@${version}`)};\n`);
  return { dir, alias };
}

function npmGraphLock(version) {
  return { version: "4", specifiers: { "npm:fx-pkg@*": version, "npm:fx-pkg@16": version }, npm: { [`fx-pkg@${version}`]: { integrity: "sha512-x", dependencies: [] } } };
}

/** A `bun install --ignore-scripts` that writes the package.json's dependencies as `installedVersion`. */
function fakeBunInstall(runs, installedVersion) {
  return async (cmd, args, cwd) => {
    const { readFileSync } = await import("node:fs");
    const packageJson = JSON.parse(readFileSync(join(cwd, "package.json"), "utf8"));
    runs.push({ args, cwd, packageJson });
    for (const name of Object.keys(packageJson.dependencies)) {
      const pkg = join(cwd, "node_modules", name);
      mkdirSync(join(pkg, "sub"), { recursive: true });
      writeFileSync(join(pkg, "package.json"), JSON.stringify({ name, version: installedVersion, main: "index.js", exports: { ".": "./index.js", "./sub": "./sub/index.js" } }));
      writeFileSync(join(pkg, "index.js"), `module.exports = ${JSON.stringify(`${name}@${installedVersion}`)};\n`);
      writeFileSync(join(pkg, "sub", "index.js"), `module.exports = ${JSON.stringify(`${name}@${installedVersion}/sub`)};\n`);
    }
    return { status: 0 };
  };
}

/** A `bun add` that "installs" alias@npm:name@version as `resolved`. */
function fakeAddRun(runs, resolved) {
  return async (cmd, args, cwd) => {
    runs.push({ args, cwd });
    const spec = args[args.length - 1];
    const m = /^([^@]+)@npm:(.+)@([^@]+)$/.exec(spec);
    const [, alias, name] = m;
    const pkg = join(cwd, "node_modules", alias);
    mkdirSync(pkg, { recursive: true });
    writeFileSync(join(pkg, "package.json"), JSON.stringify({ name, version: resolved, main: "index.js" }));
    writeFileSync(join(pkg, "index.js"), `module.exports = ${JSON.stringify(`${name}@${resolved}`)};\n`);
    return { status: 0 };
  };
}

const name = process.argv[2];
if (!(name in scenarios)) {
  console.error(`unknown scenario ${name}`);
  process.exit(2);
}
console.log(JSON.stringify(await scenarios[name]()));
// A failed assertion in a scenario leaves the fixture server running: end explicitly.
process.exit(0);
