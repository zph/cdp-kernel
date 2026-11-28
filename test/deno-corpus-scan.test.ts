import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";

const SCRIPT = resolve("scripts/deno-corpus-scan.mjs");
const FIXTURES = resolve("test/fixtures/deno-corpus");
const BUN_FLAGS = ["--no-install", "--no-env-file", "--no-macros"];
const SENTINEL_FILES = ["sentinel-ran.txt", "macro-ran.txt", "env-ran.txt", "preload-ran.txt", "pkg/postinstall-ran.txt", "pkg/index-ran.txt"].map((f) => `sentinel/${f}`).map((f) => join(FIXTURES, f));

interface Finding {
  kind: string;
  item: string;
  count: number;
  first: string;
  locations: string[];
}
interface Report {
  findings: Finding[];
  dax: { members: Record<string, number> };
}
interface Scan {
  status: number | null;
  stdout: string;
  report: Report;
}

function scan(subdir: string): Scan {
  const out = mkdtempSync(join(tmpdir(), "denoc-scan-"));
  try {
    const jsonPath = join(out, "report.json");
    const run = spawnSync("bun", [...BUN_FLAGS, SCRIPT, join(FIXTURES, subdir), "--json", jsonPath], { encoding: "utf8" });
    assert.equal(run.stderr, "", `stderr: ${run.stderr}`);
    return { status: run.status, stdout: run.stdout, report: JSON.parse(readFileSync(jsonPath, "utf8")) as Report };
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
}

function finding(report: Report, kind: string, item: string): Finding {
  const hit = report.findings.find((f) => f.kind === kind && f.item === item);
  assert.ok(hit, `no ${kind} finding for ${item}; have ${report.findings.map((f) => `${f.kind}:${f.item}`).join(", ")}`);
  return hit;
}

test("DENOC-016 all-supported fixture exits 0", () => {
  const { status, stdout, report } = scan("all-supported");
  assert.equal(status, 0, stdout);
  assert.deepEqual(report.findings, []);
});

test("DENOC-016 unsupported member, scheme, global each listed, exit 1", () => {
  const { status, stdout, report } = scan("unsupported");
  assert.equal(status, 1);
  assert.match(stdout, /deno-member\s+Deno\.serve\b/);
  assert.match(stdout, /scheme\s+data\b/);
  assert.match(stdout, /global\s+EventSource\b/);
  assert.match(stdout, /magic\s+%pip\b/);
  assert.match(finding(report, "deno-member", "Deno.serve").first, /bad-member\.ipynb:cell 1/);
  assert.equal(finding(report, "global", "EventSource").count, 1);
});

test("DENOC-016 helper modules are walked through relative imports", () => {
  const { report } = scan("unsupported");
  const serve = report.findings.filter((f) => f.item === "Deno.serve");
  assert.equal(serve.length, 1);
  assert.equal(serve[0].count, 2);
  assert.ok(serve[0].locations.some((l) => l.includes("helpers/bad-helper.ts")), JSON.stringify(serve[0].locations));
});

test("DENOC-016 indirect Deno access reported", () => {
  const { status, report } = scan("unsupported");
  assert.equal(status, 1);
  const indirect = report.findings.filter((f) => f.kind === "indirect-deno" && /indirect\.ipynb/.test(f.first));
  assert.ok(indirect.length >= 3, JSON.stringify(indirect));
});

test("DENOC-016 type-only Deno references not counted", () => {
  const { status, report } = scan("type-only");
  assert.equal(status, 0);
  assert.deepEqual(report.findings, []);
});

test("DENOC-016 import.meta.resolve reported", () => {
  const { report } = scan("unsupported");
  assert.equal(finding(report, "import-meta", "import.meta.resolve").count, 1);
});

test("DENOC-016 corpus defects are listed but do not fail the scan", () => {
  const { status, stdout, report } = scan("defects");
  assert.equal(status, 0, stdout);
  assert.match(stdout, /^corpus defects \(fail on Deno 2\.1\.10 too; not counted\):$/m);
  for (const kind of ["import-assertion", "unparseable", "missing-module"]) {
    assert.match(stdout, new RegExp(`^  ${kind}\\s`, "m"), stdout);
    assert.ok(report.findings.some((f) => f.kind === kind), kind);
  }
  assert.match(stdout, /0 unsupported item\(s\), 3 corpus defect\(s\)/);
});

test("DENOC-016 non-JSON notebook skipped, not a failure", () => {
  const { status, stdout } = scan("invalid");
  assert.equal(status, 0);
  assert.match(stdout, /^skipped: not valid JSON: .*not-json\.ipynb$/m);
});

test("DENOC-016 skipped symlinked and build-named directories are reported", () => {
  const dir = mkdtempSync(join(tmpdir(), "denoc-skips-"));
  try {
    const corpus = join(dir, "corpus");
    const elsewhere = join(dir, "elsewhere");
    mkdirSync(join(corpus, "build", "sub"), { recursive: true });
    mkdirSync(join(corpus, "dist"), { recursive: true });
    mkdirSync(elsewhere);
    const notebook = JSON.stringify({ cells: [], metadata: { kernelspec: { name: "deno" } }, nbformat: 4, nbformat_minor: 5 });
    writeFileSync(join(corpus, "build", "a.ipynb"), notebook);
    writeFileSync(join(corpus, "build", "sub", "b.ipynb"), notebook);
    writeFileSync(join(elsewhere, "c.ipynb"), notebook);
    symlinkSync(elsewhere, join(corpus, "linked"));
    const run = spawnSync("bun", [...BUN_FLAGS, SCRIPT, corpus], { encoding: "utf8" });
    assert.equal(run.status, 0, run.stdout + run.stderr);
    assert.match(run.stdout, /^INFO skipped symlinked directory: .*\/corpus\/linked$/m);
    assert.match(run.stdout, /^INFO skipped directory .*\/corpus\/build: 2 \.ipynb file\(s\)$/m);
    assert.doesNotMatch(run.stdout, /skipped directory .*dist/, "an empty build-named directory is not reported");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("DENOC-014 DENOC-016 untested dax member fails the scan", () => {
  const { status, stdout, report } = scan("unsupported");
  assert.equal(status, 1);
  assert.match(stdout, /dax-member\s+\$\.fixtureOnlyUntestedMember\b/);
  assert.match(finding(report, "dax-member", "$.fixtureOnlyUntestedMember").first, /dax-untested\.ipynb:cell 1/);
});

test("DENOC-016 dax members extracted (top-level, template, chained)", () => {
  const { report } = scan("all-supported");
  const members = report.dax.members;
  for (const member of ["$.path", "$.which", "$.raw", "$`", "$`.text"]) {
    assert.ok((members[member] ?? 0) >= 1, `${member} missing from ${JSON.stringify(members)}`);
  }
  assert.ok((members["$.path().readText"] ?? 0) >= 1, JSON.stringify(members));
  assert.equal(members["$`.text"], 2, "one in the notebook, one in the helper module");
});

test("DENOC-019 scanner: sentinels absent", () => {
  scan("sentinel");
  scan("");
  for (const file of SENTINEL_FILES) assert.equal(existsSync(file), false, `${file} exists: the scan evaluated corpus code`);
});

test("DENOC-016 unknown node: builtin is reported by the scan", () => {
  const dir = mkdtempSync(join(tmpdir(), "denoc-builtin-"));
  try {
    const source = ['import "node:does-not-exist";', 'import { join } from "node:path";', 'import { test } from "node:test";', 'import fs from "node:fs/promises";'];
    writeFileSync(
      join(dir, "nb.ipynb"),
      JSON.stringify({ cells: [{ cell_type: "code", metadata: {}, outputs: [], execution_count: null, source }], metadata: { kernelspec: { name: "deno" } }, nbformat: 4, nbformat_minor: 5 }),
    );
    const run = spawnSync("bun", [...BUN_FLAGS, SCRIPT, dir], { encoding: "utf8" });
    assert.equal(run.status, 1, run.stdout + run.stderr);
    assert.match(run.stdout, /^unsupported-builtin\s+node:does-not-exist\b/m);
    assert.doesNotMatch(run.stdout, /unsupported-builtin\s+node:(path|test|fs)/, "real builtins are not findings");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
