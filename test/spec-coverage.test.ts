// scripts/spec-coverage.mjs against small fixtures.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const SCRIPT = fileURLToPath(new URL("../scripts/spec-coverage.mjs", import.meta.url));
const FIXTURES = fileURLToPath(new URL("./fixtures/spec-coverage/", import.meta.url));
const EXIT_MISSING = 1;
// Split so this file does not itself name a real requirement id.
const P = "BUNK" + "-";

function coverage(...globs: string[]) {
  return spawnSync(process.execPath, [SCRIPT, "--spec", `${FIXTURES}spec.md`, ...globs.map((g) => `${FIXTURES}tests/${g}`)], { encoding: "utf8" });
}

test("an id is credited to the enclosing TS test title and Python test name", () => {
  const r = coverage("a.ts.txt", "b.py");
  assert.match(r.stdout, new RegExp(`^${P}001 -> .*a\\.ts\\.txt: ${P}001 is named in the title; .*b\\.py: test_python_one$`, "m"));
  assert.match(r.stdout, new RegExp(`^${P}002 -> .*a\\.ts\\.txt: covers the second$`, "m"));
});

test("an id no test names is MISSING and the exit status is 1", () => {
  const r = coverage("a.ts.txt", "b.py");
  assert.match(r.stdout, new RegExp(`^${P}003 -> MISSING$`, "m"));
  assert.equal(r.status, EXIT_MISSING);
});

test("exit status is 0 when every id is covered", () => {
  const r = coverage("*");
  assert.doesNotMatch(r.stdout, /MISSING/);
  assert.equal(r.status, 0);
});

function traps() {
  return spawnSync(process.execPath, [SCRIPT, "--spec", `${FIXTURES}traps-spec.md`, `${FIXTURES}tests/traps.*`], { encoding: "utf8" });
}

for (const [n, why] of [
  ["010", "after a test, outside it"],
  ["011", "after a regex .test( call"],
  ["012", "in a skipped test"],
  ["013", "in a todo test"],
  ["014", "in a describe after a test"],
  ["016", "in a class after a test"],
] as const) {
  test(`an id named ${why} is MISSING`, () => {
    assert.match(traps().stdout, new RegExp(`^${P}${n} -> MISSING$`, "m"));
  });
}

test("an id in a real test is still credited next to the traps", () => {
  assert.match(traps().stdout, new RegExp(`^${P}015 -> .*traps\\.py: test_control; .*traps\\.ts\\.txt: control$`, "m"));
});

// Split so this file does not itself name a real requirement id.
const D = "DENOC" + "-";

function denoc(...args: string[]) {
  return spawnSync(process.execPath, [SCRIPT, "--spec", `${FIXTURES}denoc-spec.md`, `${FIXTURES}tests/denoc.ts.txt`, ...args], { encoding: "utf8" });
}

test("a DENOC spec with ids out of numeric order is covered per id and ends with a prefixed summary", () => {
  const r = denoc();
  assert.match(r.stdout, new RegExp(`^${D}002 -> .*denoc\\.ts\\.txt: covers ${D}002$`, "m"));
  assert.match(r.stdout, new RegExp(`^${D}001 -> .*denoc\\.ts\\.txt: ${D}001 is named in the title$`, "m"));
  assert.match(r.stdout, new RegExp(`^${D}003 -> MISSING$`, "m"));
  assert.ok(r.stdout.trimEnd().endsWith("DENOC: 2/3 ids covered"), r.stdout);
  assert.equal(r.status, EXIT_MISSING);
});

test("a spec that mixes id prefixes is an error naming the ids", () => {
  const r = spawnSync(process.execPath, [SCRIPT, "--spec", `${FIXTURES}mixed-spec.md`], { encoding: "utf8" });
  assert.equal(r.status, 2);
  assert.match(r.stderr, new RegExp(`${P}001`));
  assert.match(r.stderr, new RegExp(`${D}001`));
});

test("ids of another prefix in a test do not credit this spec", () => {
  const r = spawnSync(process.execPath, [SCRIPT, "--spec", `${FIXTURES}spec.md`, `${FIXTURES}tests/denoc.ts.txt`], { encoding: "utf8" });
  assert.match(r.stdout, new RegExp(`^${P}001 -> MISSING$`, "m"));
});

test("the default globs include the Deno e2e directories", () => {
  const src = readFileSync(SCRIPT, "utf8");
  assert.match(src, /test\/e2e_deno\/\*\*\/\*\.py/);
  assert.match(src, /test\/e2e_deno_online\/\*\*\/\*\.py/);
});

test("a python test named test_ZZQ_013_x credits ZZQ-013 (underscore form)", async () => {
  const { mkdtempSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = mkdtempSync(join(tmpdir(), "cdpk-spec-py-"));
  const spec = join(dir, "spec.md");
  const file = join(dir, "test_x.py");
  writeFileSync(spec, "- ZZQ-013: The system SHALL x.\n");
  writeFileSync(file, "def test_ZZQ_013_prompt(parity):\n    assert True\n");
  const r = spawnSync(process.execPath, [SCRIPT, "--spec", spec, file], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /ZZQ-013 -> .*test_ZZQ_013_prompt/);
});

test("spec-coverage ids match whole ids only: ZZQ-01 and ZZQ-0130 do not credit ZZQ-013", async () => {
  const { mkdtempSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = mkdtempSync(join(tmpdir(), "cdpk-spec-bound-"));
  const spec = join(dir, "spec.md");
  const file = join(dir, "x.test.ts");
  writeFileSync(spec, "- ZZQ-013: The system SHALL x.\n");
  writeFileSync(file, 'test("ZZQ-0130 and AZZQ-013 and ZZQ_0131 are other ids", () => {});\n');
  const r = spawnSync(process.execPath, [SCRIPT, "--spec", spec, file], { encoding: "utf8" });
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stdout, /ZZQ-013 -> MISSING/);
});
