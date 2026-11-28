// jsr: specifier parsing, version choice and exports lookup (DENOC-004).
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { parseJsrSpecifier, pickVersion, resolveExport } from "../runtime/deno-jsr.mjs";

const JSR_MODULE_PATH = fileURLToPath(new URL("../runtime/deno-jsr.mjs", import.meta.url));

interface Parts {
  major: number;
  minor: number;
  patch: number;
  pre: string | null;
}

function parts(version: string): Parts {
  const [core, pre] = version.split(/-(.*)/s);
  const [major, minor, patch] = core.split(".").map(Number);
  return { major, minor, patch, pre: pre ?? null };
}

function order(a: string, b: string): number {
  const x = parts(a);
  const y = parts(b);
  for (const key of ["major", "minor", "patch"] as const) {
    if (x[key] !== y[key]) return x[key] < y[key] ? -1 : 1;
  }
  if (x.pre === y.pre) return 0;
  if (x.pre === null) return 1;
  if (y.pre === null) return -1;
  return x.pre < y.pre ? -1 : 1;
}

// Test-only adapter with the Bun.semver shape: exact, "^x.y.z" and "~x.y.z" (and "*").
const testSemver = {
  order,
  satisfies(version: string, range: string): boolean {
    if (range === "*") return true;
    const op = range[0] === "^" || range[0] === "~" ? range[0] : "";
    const base = parts(range.slice(op.length));
    const v = parts(version);
    if (order(version, range.slice(op.length)) < 0) return false;
    if (op === "") return order(version, range) === 0;
    if (op === "~") return v.major === base.major && v.minor === base.minor;
    if (base.major > 0) return v.major === base.major;
    return v.major === 0 && v.minor === base.minor;
  },
};

test("DENOC-004 parse and validate specifiers", () => {
  assert.deepEqual(parseJsrSpecifier("jsr:@std/yaml@^1.0.0/parse"), {
    scope: "std",
    name: "yaml",
    range: "^1.0.0",
    subpath: "parse",
  });
  assert.deepEqual(parseJsrSpecifier("jsr:/@std/yaml"), { scope: "std", name: "yaml", range: null, subpath: "" });
  assert.deepEqual(parseJsrSpecifier("jsr:@david/dax@0.42.0/deep/x.ts"), {
    scope: "david",
    name: "dax",
    range: "0.42.0",
    subpath: "deep/x.ts",
  });
  for (const bad of ["jsr:std/yaml", "jsr:@Std/yaml", "jsr:@std/Yaml", "jsr:@std", "jsr:@/x", "jsr:@std/../x", "jsr:@std/yaml@", "npm:yaml"]) {
    assert.throws(() => parseJsrSpecifier(bad), (err: Error) => err instanceof TypeError && err.message.includes(bad), bad);
  }
  assert.throws(() => parseJsrSpecifier(`jsr:@${"a".repeat(65)}/x`), TypeError);
});

const META = {
  scope: "std",
  name: "yaml",
  versions: {
    "1.0.0": {},
    "1.0.5": {},
    "1.1.0": { yanked: true },
    "1.0.9": {},
    "2.0.0": {},
    "2.1.0-beta.1": {},
    "0.9.0": {},
  },
};

test("DENOC-004 highest non-yanked match, prerelease rules", () => {
  assert.equal(pickVersion(META, "^1.0.0", testSemver), "1.0.9", "yanked 1.1.0 skipped");
  assert.equal(pickVersion(META, "~1.0.0", testSemver), "1.0.9");
  assert.equal(pickVersion(META, "1.0.5", testSemver), "1.0.5");
  assert.equal(pickVersion(META, "*", testSemver), "2.0.0", "prerelease excluded for *");
  assert.equal(pickVersion(META, null, testSemver), "2.0.0", "null means all stable");
  assert.equal(pickVersion(META, "^3.0.0", testSemver), null);
  assert.equal(pickVersion(META, "^2.1.0-beta.1", testSemver), "2.1.0-beta.1", "range names a prerelease");
  assert.equal(pickVersion({ versions: { "1.0.0": { yanked: true } } }, "*", testSemver), null);
});

test("DENOC-004 highest non-yanked match under Bun.semver", (t) => {
  const probe = spawnSync("bun", ["--version"], { encoding: "utf8" });
  if (probe.error) {
    t.skip("bun is not on PATH");
    return;
  }
  const script = `import { pickVersion } from ${JSON.stringify(JSR_MODULE_PATH)};
const meta = ${JSON.stringify(META)};
console.log(JSON.stringify([pickVersion(meta, "^1.0.0", Bun.semver), pickVersion(meta, "*", Bun.semver), pickVersion(meta, "^2.1.0-beta.1", Bun.semver)]));`;
  const run = spawnSync("bun", ["--no-install", "-e", script], { encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(JSON.parse(run.stdout.trim()), ["1.0.9", "2.0.0", "2.1.0-beta.1"]);
});

test("DENOC-004 exports subpath", () => {
  const versionMeta = { exports: { ".": "./mod.ts", "./parse": "./src/parse.ts", "./nested/x": "./nested/x.ts" } };
  assert.equal(resolveExport(versionMeta, "@std/yaml", ""), "/mod.ts");
  assert.equal(resolveExport(versionMeta, "@std/yaml", "."), "/mod.ts");
  assert.equal(resolveExport(versionMeta, "@std/yaml", "parse"), "/src/parse.ts");
  assert.equal(resolveExport(versionMeta, "@std/yaml", "nested/x"), "/nested/x.ts");
  assert.throws(() => resolveExport(versionMeta, "@std/yaml", "missing"), /@std\/yaml.*"\.\/missing"|"\.\/missing".*@std\/yaml/);
  assert.throws(() => resolveExport({ exports: {} }, "@std/yaml", ""), /@std\/yaml/);
  assert.throws(() => resolveExport({ exports: "./mod.ts" }, "@std/yaml", "x"), /@std\/yaml/);
  assert.equal(resolveExport({ exports: "./mod.ts" }, "@std/yaml", ""), "/mod.ts", "string exports is the root");
});
