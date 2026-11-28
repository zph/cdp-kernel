// Trusted directories for the ancestor search (AUDITFIX-001..005, 019, 020).
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync, lstatSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import {
  findLockFile,
  isTrustedCandidate,
  isTrustedDir,
  LOCK_FILE,
  trustedAncestors,
  writeLock,
} from "../runtime/node-hooks.mjs";
import { projectTypeScript, findTypeScript } from "../src/typescript-package.ts";
import { findWranglerConfig, startMiniflare } from "../src/workers-project.ts";
import { findDenoConfig } from "../src/deno-config.ts";
import { DenoResolver } from "../src/deno-types.ts";

const posix = process.getuid !== undefined;
const skip = posix ? false : "needs POSIX uids";
const OPEN_MODE = 0o777;
const SHARED_GROUP_MODE = 0o775;
const OTHER_WRITE_MODE = 0o757;
const OWN_MODE = 0o755;

/**
 * R (mkdtemp, private), R/up (0777: untrusted), R/up/nb (0755: the notebook).
 * Modes are restored on cleanup so rmSync can remove everything.
 */
function fixture(t: TestContext): { root: string; up: string; nb: string } {
  const root = mkdtempSync(join(tmpdir(), "cdpk-trust-"));
  const up = join(root, "up");
  const nb = join(up, "nb");
  mkdirSync(nb, { recursive: true });
  chmodSync(up, OPEN_MODE);
  chmodSync(nb, OWN_MODE);
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return { root, up, nb };
}

/** A notebook dir on a safe path: R/safe, with R private. */
function safeNotebook(t: TestContext): string {
  const { root } = fixture(t);
  const nb = join(root, "safe");
  mkdirSync(nb);
  chmodSync(nb, OWN_MODE);
  return nb;
}

function fakeTypeScript(dir: string, marker?: string): void {
  const pkg = join(dir, "node_modules", "typescript");
  mkdirSync(pkg, { recursive: true });
  writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: "typescript", version: "6.0.0", main: "index.js" }));
  writeFileSync(join(pkg, "index.js"), marker ? `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "ran");` : "");
}

test("AUDITFIX-001: a dir owned by this uid and not group/other-writable is trusted; 0775, 0757 and another uid are not", { skip }, (t) => {
  const { root } = fixture(t);
  const dir = join(root, "d");
  mkdirSync(dir);
  chmodSync(dir, OWN_MODE);
  assert.equal(isTrustedDir(dir), true);
  assert.equal(isTrustedDir("/"), true, "root-owned 0755");
  assert.equal(isTrustedDir(dir, { uid: process.getuid!() + 1 }), false, "owned by someone else");
  chmodSync(dir, SHARED_GROUP_MODE);
  assert.equal(isTrustedDir(dir), false, "group-writable");
  chmodSync(dir, OTHER_WRITE_MODE);
  assert.equal(isTrustedDir(dir), false, "other-writable");
  assert.equal(isTrustedDir(join(root, "missing")), false);
});

test("AUDITFIX-002: trustedAncestors stops before the first untrusted ancestor", { skip }, (t) => {
  const { nb } = fixture(t);
  assert.deepEqual(trustedAncestors(nb), [nb]);
});

test("AUDITFIX-003: an untrusted notebook dir has no trusted ancestors", { skip }, (t) => {
  const { up } = fixture(t);
  assert.deepEqual(trustedAncestors(up), []);
});

test("AUDITFIX-005: with no POSIX uid every ancestor is searched and every candidate is usable", (t) => {
  const { up, nb } = fixture(t);
  const all = trustedAncestors(nb, { uid: null });
  assert.ok(all.includes(up), "the 0777 dir is still searched");
  if (process.platform !== "win32") assert.equal(all.at(-1), "/");
  assert.equal(isTrustedDir(up, { uid: null }), true);
  assert.equal(isTrustedCandidate(up, { uid: null }), true);
});

test("AUDITFIX-020: a candidate under an untrusted subdirectory of a trusted dir is not usable", { skip }, (t) => {
  const { root } = fixture(t);
  const nb = join(root, "nb");
  mkdirSync(join(nb, "node_modules", "typescript"), { recursive: true });
  chmodSync(nb, OWN_MODE);
  assert.equal(isTrustedCandidate(join(nb, "node_modules", "typescript")), true);
  chmodSync(join(nb, "node_modules"), OPEN_MODE);
  assert.equal(isTrustedCandidate(join(nb, "node_modules", "typescript")), false);
});

test("AUDITFIX-020: a candidate symlinked into an untrusted directory is not usable", { skip }, (t) => {
  const { root, up } = fixture(t);
  const nb = join(root, "nb");
  mkdirSync(nb);
  chmodSync(nb, OWN_MODE);
  writeFileSync(join(up, "deno.json"), "{}");
  symlinkSync(join(up, "deno.json"), join(nb, "deno.json"));
  assert.equal(isTrustedCandidate(join(nb, "deno.json")), false);
  assert.equal(findDenoConfig(nb), null);
});

test("AUDITFIX-002: a typescript above an untrusted directory isn't loaded", { skip }, (t) => {
  const { up, nb } = fixture(t);
  fakeTypeScript(up);
  assert.equal(projectTypeScript(nb), null);
});

test("AUDITFIX-002: a typescript in the trusted notebook dir is still found", { skip }, (t) => {
  // A notebook on a safe path (R is private), not under the 0777 R/up (AUDITFIX-020).
  const nb = safeNotebook(t);
  fakeTypeScript(nb);
  assert.equal(projectTypeScript(nb)?.from, "project");
});

test("AUDITFIX-020: a typescript in a world-writable node_modules isn't loaded", { skip }, (t) => {
  const nb = safeNotebook(t);
  fakeTypeScript(nb);
  assert.equal(projectTypeScript(nb)?.from, "project", "loaded while node_modules is private");
  fakeTypeScript(nb);
  chmodSync(join(nb, "node_modules"), OPEN_MODE);
  assert.equal(projectTypeScript(nb), null);
});

test("AUDITFIX-003: in an untrusted notebook dir, findTypeScript doesn't use the project's", { skip }, (t) => {
  const { nb } = fixture(t);
  fakeTypeScript(nb);
  chmodSync(nb, OPEN_MODE);
  assert.equal(projectTypeScript(nb), null);
  const found = findTypeScript(nb);
  assert.ok(found === null || found.from === "cache");
});

test("AUDITFIX-002: a wrangler config above an untrusted dir isn't found", { skip }, (t) => {
  const { up, nb } = fixture(t);
  writeFileSync(join(up, "wrangler.jsonc"), "{}");
  assert.equal(findWranglerConfig(nb), null);
});

test("AUDITFIX-003: a wrangler config in an untrusted notebook dir isn't found", { skip }, (t) => {
  const { nb } = fixture(t);
  writeFileSync(join(nb, "wrangler.jsonc"), "{}");
  chmodSync(nb, OPEN_MODE);
  assert.equal(findWranglerConfig(nb), null);
});

/** A stub package that records being loaded. */
function stubPackage(dir: string, name: string, marker: string, extra: Record<string, unknown> = {}): void {
  const pkg = join(dir, "node_modules", name);
  mkdirSync(pkg, { recursive: true });
  writeFileSync(join(pkg, "package.json"), JSON.stringify({ name, version: "1.0.0", main: "index.js", ...extra }));
  writeFileSync(join(pkg, "index.js"), `require("node:fs").appendFileSync(${JSON.stringify(marker)}, ${JSON.stringify(name + "\n")});`);
}

test("AUDITFIX-020: a project wrangler resolved from an untrusted ancestor isn't loaded", { skip }, async (t) => {
  const { up, nb } = fixture(t);
  const marker = join(nb, "ran.txt");
  writeFileSync(join(nb, "wrangler.jsonc"), "{}");
  stubPackage(up, "wrangler", marker);
  await assert.rejects(startMiniflare(join(nb, "wrangler.jsonc"), nb), /outside the project's trusted directories/);
  assert.equal(existsSync(marker), false, "wrangler's code never ran");
});

test("AUDITFIX-020: a miniflare resolved from an untrusted ancestor isn't loaded, nor is wrangler", { skip }, async (t) => {
  const { up, nb } = fixture(t);
  const marker = join(nb, "ran.txt");
  writeFileSync(join(nb, "wrangler.jsonc"), "{}");
  stubPackage(nb, "wrangler", marker);
  stubPackage(up, "miniflare", marker);
  await assert.rejects(startMiniflare(join(nb, "wrangler.jsonc"), nb), /outside the project's trusted directories/);
  assert.equal(existsSync(marker), false, "neither wrangler nor miniflare ran");
});

test("AUDITFIX-002: a deno.json above an untrusted dir isn't found", { skip }, (t) => {
  const { up, nb } = fixture(t);
  writeFileSync(join(up, "deno.json"), "{}");
  assert.equal(findDenoConfig(nb), null);
});

test("AUDITFIX-003: a deno.json in an untrusted notebook dir isn't found", { skip }, (t) => {
  const { nb } = fixture(t);
  writeFileSync(join(nb, "deno.jsonc"), "{}");
  chmodSync(nb, OPEN_MODE);
  assert.equal(findDenoConfig(nb), null);
});

test("AUDITFIX-002: a lockfile above an untrusted dir isn't found", { skip }, (t) => {
  const { up, nb } = fixture(t);
  writeFileSync(join(up, LOCK_FILE), "{}");
  assert.equal(findLockFile(nb), null);
  // One on a safe path is found (R/up is 0777, so nothing under it is, AUDITFIX-020).
  const safe = safeNotebook(t);
  writeFileSync(join(safe, LOCK_FILE), "{}");
  assert.equal(findLockFile(safe), join(safe, LOCK_FILE));
});

test("AUDITFIX-004: writeLock doesn't follow a symlink planted at the old temp name", { skip }, (t) => {
  const { root } = fixture(t);
  const lock = join(root, LOCK_FILE);
  const victim = join(root, "victim");
  writeFileSync(victim, "keep");
  writeFileSync(lock, "{}");
  symlinkSync(victim, `${lock}.${process.pid}.tmp`);
  writeLock(lock, { version: 1, packages: { "a@*": "1.0.0" } });
  assert.equal(readFileSync(victim, "utf8"), "keep");
  assert.equal(lstatSync(lock).isFile(), true);
  assert.deepEqual(JSON.parse(readFileSync(lock, "utf8")).packages, { "a@*": "1.0.0" });
});

test("AUDITFIX-004: writeLock replaces a symlinked lockfile instead of writing through it", { skip }, (t) => {
  const { root } = fixture(t);
  const lock = join(root, LOCK_FILE);
  const victim = join(root, "victim");
  writeFileSync(victim, "keep");
  symlinkSync(victim, lock);
  writeLock(lock, { version: 1, packages: {} });
  assert.equal(readFileSync(victim, "utf8"), "keep");
  assert.equal(lstatSync(lock).isFile(), true);
});

test("AUDITFIX-019: deno info outside a project runs with --no-config", () => {
  const calls: string[][] = [];
  const resolver = new DenoResolver({ root: "/virtual" }, (args) => {
    calls.push(args);
    return { status: 1, stdout: "" };
  });
  resolver.lookup("npm:left-pad");
  const info = calls.find((args) => args[0] === "info");
  assert.ok(info, "deno info ran");
  assert.ok(info.includes("--no-config"));
});

// A fake filesystem for safe-path checks that need root-owned directories.
const ROOT = 0;
const STICKY_OPEN_MODE = 0o1777;
const PRIVATE_MODE = 0o700;
const ROOT_MODE = 0o755;
type FakeEntry = { uid: number; mode: number; dir: boolean };
function fakeFs(entries: Record<string, FakeEntry>, links: Record<string, string> = {}) {
  return {
    stat(path: string) {
      const entry = entries[path];
      if (entry === undefined) throw Object.assign(new Error(`ENOENT ${path}`), { code: "ENOENT" });
      return { uid: entry.uid, mode: entry.mode, isDirectory: () => entry.dir };
    },
    realpath(path: string) {
      for (const [from, to] of Object.entries(links)) {
        if (path === from || path.startsWith(from + "/")) return to + path.slice(from.length);
      }
      if (entries[path] === undefined) throw new Error(`ENOENT ${path}`);
      return path;
    },
  };
}
const me = process.getuid?.() ?? 1000;
const sharedTmp = {
  "/": { uid: ROOT, mode: ROOT_MODE, dir: true },
  "/private": { uid: ROOT, mode: ROOT_MODE, dir: true },
  "/private/tmp": { uid: ROOT, mode: STICKY_OPEN_MODE, dir: true },
  "/private/tmp/me": { uid: me, mode: PRIVATE_MODE, dir: true },
  "/private/tmp/me/wrangler.jsonc": { uid: me, mode: 0o644, dir: false },
  "/private/tmp/planted.json": { uid: me + 1, mode: 0o644, dir: false },
};

test("AUDITFIX-020: a candidate under a user-owned 0700 dir inside a root sticky 0777 dir is accepted", () => {
  const fs = fakeFs(sharedTmp);
  assert.equal(isTrustedCandidate("/private/tmp/me/wrangler.jsonc", { uid: me, ...fs }), true);
});

test("AUDITFIX-020: a candidate directly inside a sticky world-writable dir is rejected", () => {
  const fs = fakeFs(sharedTmp);
  assert.equal(isTrustedCandidate("/private/tmp/planted.json", { uid: me, ...fs }), false);
});

test("AUDITFIX-020: a candidate reached through a /tmp -> /private/tmp style symlinked ancestor is accepted", () => {
  const fs = fakeFs(sharedTmp, { "/tmp": "/private/tmp" });
  assert.equal(isTrustedCandidate("/tmp/me/wrangler.jsonc", { uid: me, ...fs }), true);
});

test("AUDITFIX-020: a candidate in this machine's temporary directory, outside any project, is accepted", { skip }, (t) => {
  const dir = mkdtempSync(join(tmpdir(), "cdpk-safe-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "wrangler.jsonc"), "{}");
  assert.equal(isTrustedCandidate(join(dir, "wrangler.jsonc")), true);
});

test("AUDITFIX-020: a symlink into a 0777 non-sticky dir is rejected", { skip }, (t) => {
  const { root, up } = fixture(t);
  writeFileSync(join(up, "index.js"), "");
  symlinkSync(join(up, "index.js"), join(root, "link.js"));
  assert.equal(isTrustedCandidate(join(root, "link.js")), false);
});
