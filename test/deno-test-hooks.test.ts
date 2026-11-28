// N16: kernel --deno-test-hooks is honoured only for a module inside the package's own test/ directory.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { checkDenoTestHooks } from "../src/bun-target.ts";

const MAIN = fileURLToPath(new URL("../src/main.ts", import.meta.url));
const HOOKS = fileURLToPath(new URL("./deno-test-hooks.mjs", import.meta.url));
const ROOT = fileURLToPath(new URL("../", import.meta.url));

function scratch(t: { after(fn: () => void): void }): string {
  const dir = mkdtempSync(join(tmpdir(), "cdpk-hooks-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function kernel(hooks: string, dir: string, env: Record<string, string> = {}) {
  writeFileSync(join(dir, "conn.json"), "{}");
  return spawnSync(process.execPath, [MAIN, "kernel", "--runtime", "bun", "--deno-compat", "--deno-test-hooks", hooks, "--conn", join(dir, "conn.json")], {
    encoding: "utf8",
    env: { ...process.env, ...env },
  });
}

test("DENOC-020 test hooks outside test/ are refused", (t) => {
  const dir = scratch(t);
  const outside = join(dir, "hooks.mjs");
  writeFileSync(outside, "export const fetch = () => { throw new Error('loaded'); };\n");
  const r = kernel(outside, dir);
  assert.equal(r.status, 2, r.stderr);
  assert.match(r.stderr, /--deno-test-hooks .* test\//);
  const missing = kernel(join(dir, "none.mjs"), dir);
  assert.equal(missing.status, 2, missing.stderr);
  // A link in a temp dir to a module outside test/ resolves outside, and is refused.
  const link = join(dir, "link.mjs");
  symlinkSync(join(ROOT, "src", "main.ts"), link);
  assert.throws(() => checkDenoTestHooks(link), /--deno-test-hooks/);
  // realpath decides, so a link to the repo's own hooks module is accepted.
  const good = join(dir, "good.mjs");
  symlinkSync(HOOKS, good);
  assert.equal(checkDenoTestHooks(good), HOOKS);
  assert.equal(checkDenoTestHooks(HOOKS), HOOKS);
  // ".." cannot climb out of test/.
  assert.throws(() => checkDenoTestHooks(join(ROOT, "test", "..", "package.json")), /--deno-test-hooks/);
});

test("DENOC-020 test hooks are for compat only", (t) => {
  const dir = scratch(t);
  writeFileSync(join(dir, "conn.json"), "{}");
  const r = spawnSync(process.execPath, [MAIN, "kernel", "--runtime", "node", "--deno-test-hooks", HOOKS, "--conn", join(dir, "conn.json")], { encoding: "utf8" });
  assert.equal(r.status, 2, r.stderr);
  assert.match(r.stderr, /--deno-test-hooks/);
});

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? sourceFiles(path) : /\.(ts|mjs)$/.test(name) ? [path] : [];
  });
}

test("DENOC-020 no env var enables test hooks", () => {
  const offenders = [...sourceFiles(join(ROOT, "src")), ...sourceFiles(join(ROOT, "runtime"))].filter((file) =>
    /process\.env[^\n]*TEST_HOOKS|env\.get\([^)]*TEST_HOOKS/i.test(readFileSync(file, "utf8"))
  );
  assert.deepEqual(offenders, []);
});
