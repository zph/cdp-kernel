// scripts/deno-oracle.mjs: which Deno the differential tests compare against.
import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
// @ts-expect-error plain .mjs script without types
import { DENO_ORACLE_VERSION, findOracle } from "../scripts/deno-oracle.mjs";

const SCRIPT = fileURLToPath(new URL("../scripts/deno-oracle.mjs", import.meta.url));
const EXPECTED_VERSION = "2.1.10";
const EXIT_UNAVAILABLE = 2;
const WRONG_DENO = "deno 2.7.14 (stable, release, aarch64-apple-darwin)";
const NODE_LIKE = "v22.0.0";
const OKAY_DENO = `deno ${EXPECTED_VERSION} (stable, release, aarch64-apple-darwin)`;
const NO_ENV = { PATH: "/nonexistent-oracle-test-path" };

const dirs: string[] = [];
function tmp(): string {
  const dir = mkdtempSync(join(tmpdir(), "deno-oracle-"));
  dirs.push(dir);
  return dir;
}
test.after(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

/** A shell script that prints `line` for any arguments. */
function fakeExecutable(dir: string, name: string, line: string): string {
  const path = join(dir, name);
  writeFileSync(path, `#!/bin/sh\necho '${line}'\n`);
  chmodSync(path, 0o755);
  return path;
}

function writeSpec(kernelsRoot: string, argv: string[], metadata?: Record<string, unknown>): void {
  const dir = join(kernelsRoot, "kernels", "deno");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "kernel.json"), JSON.stringify({ argv, display_name: "Deno", language: "typescript", ...(metadata ? { metadata } : {}) }));
}

test("DENOC-018 the pinned oracle version is 2.1.10", () => {
  assert.equal(DENO_ORACLE_VERSION, EXPECTED_VERSION);
});

test("DENOC-018 DENO_ORACLE wins over the kernelspec and PATH", () => {
  const dir = tmp();
  const fromEnv = fakeExecutable(dir, "env-deno", OKAY_DENO);
  const spec = fakeExecutable(dir, "spec-deno", OKAY_DENO);
  writeSpec(dir, [spec, "jupyter"]);
  const found = findOracle({ env: { ...NO_ENV, DENO_ORACLE: fromEnv, JUPYTER_PATH: dir } });
  assert.equal(found.path, fromEnv);
  assert.equal(found.version, EXPECTED_VERSION);
});

test("DENOC-018 the deno kernelspec's argv[0] is used, found through JUPYTER_PATH", () => {
  const dir = tmp();
  const bin = fakeExecutable(dir, "spec-deno", OKAY_DENO);
  writeSpec(dir, [bin, "jupyter", "--kernel"]);
  const found = findOracle({ env: { ...NO_ENV, JUPYTER_PATH: dir, JUPYTER_DATA_DIR: join(dir, "empty") } });
  assert.equal(found.path, bin);
});

test("DENOC-018 the deno kernelspec in JUPYTER_DATA_DIR is found", () => {
  const dir = tmp();
  const bin = fakeExecutable(dir, "data-deno", OKAY_DENO);
  writeSpec(dir, [bin, "jupyter"]);
  assert.equal(findOracle({ env: { ...NO_ENV, JUPYTER_DATA_DIR: dir } }).path, bin);
});

test("DENOC-018 when the deno kernelspec is ours (asDeno) the saved copy's argv[0] is used", () => {
  const dir = tmp();
  const ours = fakeExecutable(dir, "cdp-kernel-node", NODE_LIKE);
  const real = fakeExecutable(dir, "real-deno", OKAY_DENO);
  writeSpec(dir, [ours, "main.ts"], { asDeno: true });
  const saved = join(dir, "cdp-kernel", "replaced-kernelspecs", "deno");
  mkdirSync(saved, { recursive: true });
  writeFileSync(join(saved, "kernel.json"), JSON.stringify({ argv: [real, "jupyter"] }));
  const found = findOracle({ env: { ...NO_ENV, JUPYTER_DATA_DIR: dir } });
  assert.equal(found.path, real);
});

test("DENOC-018 a deno on PATH is the last resort", () => {
  const dir = tmp();
  const bin = fakeExecutable(dir, "deno", OKAY_DENO);
  const found = findOracle({ env: { PATH: dir, JUPYTER_DATA_DIR: join(dir, "empty") } });
  assert.equal(found.path, bin);
});

for (const [what, line] of [["Deno 2.7.14", WRONG_DENO], ["a node-like v22.0.0", NODE_LIKE]] as const) {
  test(`DENOC-018 ${what} is refused with the install message`, () => {
    const dir = tmp();
    const bin = fakeExecutable(dir, "deno", line);
    assert.throws(
      () => findOracle({ env: { ...NO_ENV, DENO_ORACLE: bin } }),
      (err: Error) => err.message.startsWith(`oracle Deno is ${bin} `) && err.message.includes("tests need Deno 2.1.10 (DENO_ORACLE_VERSION). Install it and set DENO_ORACLE"),
    );
  });
}

test("DENOC-018 no Deno anywhere says missing", () => {
  const dir = tmp();
  assert.throws(() => findOracle({ env: { ...NO_ENV, JUPYTER_DATA_DIR: dir } }), /oracle Deno is .* missing; tests need Deno 2\.1\.10/);
});

test("DENOC-018 the CLI prints path and version, --path only the path, and exits 2 on failure", () => {
  const dir = tmp();
  const bin = fakeExecutable(dir, "deno", OKAY_DENO);
  const env = { ...NO_ENV, DENO_ORACLE: bin };
  const both = spawnSync(process.execPath, [SCRIPT], { encoding: "utf8", env });
  assert.equal(both.stdout.trim(), `${bin} ${EXPECTED_VERSION}`);
  const pathOnly = spawnSync(process.execPath, [SCRIPT, "--path"], { encoding: "utf8", env });
  assert.equal(pathOnly.stdout.trim(), bin);
  const bad = spawnSync(process.execPath, [SCRIPT], { encoding: "utf8", env: { ...NO_ENV, DENO_ORACLE: fakeExecutable(dir, "bad", WRONG_DENO) } });
  assert.equal(bad.status, EXIT_UNAVAILABLE);
  assert.match(bad.stderr, /tests need Deno 2\.1\.10/);
});

test("DENOC-018 the real oracle on this machine resolves to 2.1.10", () => {
  const found = findOracle();
  assert.equal(found.version, EXPECTED_VERSION);
});
