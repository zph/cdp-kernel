// Deno lockfile normalization and the npm graph helpers (DENOC-003, DENOC-004, DENOC-005).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { lockKey, npmGraphHash, npmProjectFromLock, parseDenoLock } from "../runtime/deno-lock.mjs";

const FIXTURE_DIR = new URL("./fixtures/deno-lock/", import.meta.url);
const STAT = { mtimeMs: 1, size: 2 };
const LOCK_VERSIONS = ["2", "3", "4", "5"];
const PIN_VERSIONS = ["3", "4", "5"];

function fixturePath(name: string): string {
  return fileURLToPath(new URL(name, FIXTURE_DIR));
}

function load(name: string) {
  const path = fixturePath(name);
  return parseDenoLock(readFileSync(path, "utf8"), path, STAT);
}

const REMOTE_URL = "https://deno.land/std@0.200.0/yaml.ts";

test("DENOC-003 v2/v3/v4/v5 normalize", () => {
  for (const version of LOCK_VERSIONS) {
    const lock = load(`v${version}.json`);
    assert.equal(lock.version, version);
    assert.equal(lock.mtimeMs, STAT.mtimeMs);
    assert.equal(lock.size, STAT.size);
    assert.equal(lock.remote.get(REMOTE_URL), "a".repeat(64), `v${version} remote`);
  }
  for (const version of PIN_VERSIONS) {
    const lock = load(`v${version}.json`);
    assert.equal(lock.redirects.get("https://deno.land/std/yaml.ts"), REMOTE_URL, `v${version} redirects`);
    assert.equal(lock.jsrIntegrity.get("@std/yaml@1.0.5"), "b".repeat(64), `v${version} jsr integrity`);
    assert.equal(lock.jsrPins.get(lockKey("jsr", "@std/yaml", "^1.0.0")), "1.0.5", `v${version} ranged jsr pin`);
    assert.equal(lock.npmPins.get(lockKey("npm", "chalk", "5")), "5.3.0", `v${version} ranged npm pin`);
  }
  assert.equal(load("v2.json").jsrPins.size, 0);
  assert.equal(load("v2.json").npmPackages.size, 0);
});

test("DENOC-003 conflict markers fail naming the lockfile", () => {
  const path = fixturePath("conflict.lock");
  assert.throws(
    () => parseDenoLock(readFileSync(path, "utf8"), path, STAT),
    (err: Error) => err.message.startsWith(`cannot use lockfile ${path}: `),
  );
});

test("DENOC-003 conflict markers are named as such", () => {
  const path = fixturePath("conflict.lock");
  assert.throws(() => parseDenoLock(readFileSync(path, "utf8"), path, STAT), /unresolved merge conflict markers/);
  assert.throws(() => parseDenoLock("{ \"version\": ", "/p/deno.lock", STAT), /not valid JSON/);
});

test("DENOC-003 unknown version fails closed", () => {
  const path = fixturePath("unknown.json");
  assert.throws(
    () => parseDenoLock(readFileSync(path, "utf8"), path, STAT),
    (err: Error) => err.message.startsWith(`cannot use lockfile ${path}: `) && err.message.includes("9"),
  );
  assert.throws(() => parseDenoLock("{}", "/p/deno.lock", STAT), /cannot use lockfile \/p\/deno\.lock: /);
  assert.throws(() => parseDenoLock("[]", "/p/deno.lock", STAT), /cannot use lockfile \/p\/deno\.lock: /);
});

test("DENOC-004 unranged specifier uses the @* pin (v3 and v4 forms)", () => {
  assert.equal(lockKey("jsr", "@std/path", null), "jsr:@std/path@*");
  assert.equal(lockKey("npm", "yaml", "*"), "npm:yaml@*");
  for (const version of PIN_VERSIONS) {
    const lock = load(`v${version}.json`);
    assert.equal(lock.jsrPins.get(lockKey("jsr", "@std/path", null)), "1.0.2", `v${version} jsr`);
    assert.equal(lock.npmPins.get(lockKey("npm", "yaml", null)), "2.4.0", `v${version} npm`);
  }
});

test("DENOC-005 npm pins with peer suffix stripped", () => {
  for (const version of PIN_VERSIONS) {
    const lock = load(`v${version}.json`);
    assert.equal(lock.npmPins.get("npm:yaml@*"), "2.4.0");
    const yaml = lock.npmPackages.get("yaml@2.4.0");
    assert.ok(yaml, `v${version} yaml@2.4.0 present from the peer-suffixed key`);
    assert.equal(yaml.dependencies.get("react"), "18.0.0");
    assert.equal(yaml.dependencies.get("ms"), "2.1.3");
    assert.equal(lock.npmPackages.get("react@18.0.0")?.dependencies.get("ms"), "2.0.0");
  }
});

test("DENOC-005 npmProjectFromLock: top-level deps, single-version overrides, nested overrides for multi-version names", () => {
  for (const version of PIN_VERSIONS) {
    const project = npmProjectFromLock(load(`v${version}.json`));
    assert.deepEqual(project.packageJson, {
      private: true,
      dependencies: { chalk: "5.3.0", yaml: "2.4.0" },
      overrides: {
        chalk: "5.3.0",
        react: { ".": "18.0.0", ms: "2.0.0" },
        yaml: { ".": "2.4.0", ms: "2.1.3" },
      },
    });
    assert.deepEqual(project.multiVersion, ["ms"]);
    assert.deepEqual(project.unexpressible, []);
  }
});

test("DENOC-005 npmProjectFromLock: multi-version parent gets nested-only overrides; conflicting parent versions are unexpressible", () => {
  const lockText = (conflict: boolean) =>
    JSON.stringify({
      version: "4",
      specifiers: { "npm:app@*": "1.0.0" },
      npm: {
        "app@1.0.0": { integrity: "x", dependencies: ["lib@1.0.0", "child@1.0.0"] },
        "lib@1.0.0": { integrity: "x", dependencies: ["child@1.0.0"] },
        "lib@2.0.0": { integrity: "x", dependencies: [conflict ? "child@2.0.0" : "child@1.0.0"] },
        "child@1.0.0": { integrity: "x" },
        "child@2.0.0": { integrity: "x" },
      },
    });
  const same = npmProjectFromLock(parseDenoLock(lockText(false), "/p/same", STAT));
  assert.deepEqual(same.packageJson.overrides.lib, { child: "1.0.0" }, "lib is multi-version: nested only, no \".\" key");
  assert.deepEqual(same.packageJson.overrides.app, { ".": "1.0.0", lib: "1.0.0", child: "1.0.0" });
  assert.deepEqual(same.unexpressible, []);
  const conflict = npmProjectFromLock(parseDenoLock(lockText(true), "/p/conflict", STAT));
  assert.deepEqual(conflict.unexpressible, ["lib -> child"], "two versions of lib need different child versions: Bun overrides are keyed by name");
});

test("DENOC-005 npmGraphHash is stable under key order", () => {
  const text = readFileSync(fixturePath("v4.json"), "utf8");
  const reordered = JSON.parse(text);
  reordered.npm = Object.fromEntries(Object.entries(reordered.npm).reverse());
  reordered.specifiers = Object.fromEntries(Object.entries(reordered.specifiers).reverse());
  const a = npmGraphHash(parseDenoLock(text, "/p/a", STAT));
  const b = npmGraphHash(parseDenoLock(JSON.stringify(reordered), "/p/b", STAT));
  assert.match(a, /^[0-9a-f]{64}$/);
  assert.equal(a, b);
  assert.equal(npmGraphHash(load("v3.json")), a, "v3 and v4 hold the same graph");
  const changed = JSON.parse(text);
  changed.npm["ms@2.0.0"] = { integrity: "x" };
  delete changed.npm["react@18.0.0"].dependencies;
  assert.notEqual(npmGraphHash(parseDenoLock(JSON.stringify(changed), "/p/c", STAT)), a);
});
