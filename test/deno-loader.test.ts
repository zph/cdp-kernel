// The Deno loader on Bun (design D1, D2, D4, D8, 17.1): sessions, the single Bun.build pass, remote/local rules,
// jsr, npm pins. Each test runs a scenario script under Bun (test/deno-loader/scenario.mjs), which owns the
// fixture server, the temp project and the loader, and asserts here on its JSON observation.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { hasBun } from "./bun.ts";
import { npmGraphHash, parseDenoLock } from "../runtime/deno-lock.mjs";

const SCRIPT = fileURLToPath(new URL("./deno-loader/scenario.mjs", import.meta.url));
const BUN_FLAGS = ["--no-install", "--no-env-file", "--no-macros"];
const HOST = "https://fx.test";
const skip = hasBun() ? false : "bun is not installed";

// `hangGuardMs` only ends a scenario that deadlocks; no test asserts on elapsed time.
function scenario<T = Record<string, any>>(name: string, hangGuardMs?: number): T {
  const run = spawnSync("bun", [...BUN_FLAGS, SCRIPT, name], { encoding: "utf8", timeout: hangGuardMs, env: { ...process.env, DENO_NO_UPDATE_CHECK: "1" } });
  assert.equal(run.status, 0, `scenario ${name} failed (exit ${run.status}): ${run.stderr.slice(-1500)}`);
  const lines = run.stdout.trim().split("\n");
  return JSON.parse(lines[lines.length - 1]) as T;
}

test("DENOC-001 helper static import through an alias", { skip }, () => {
  const r = scenario("alias");
  assert.equal(r.out, 11, "an import-map prefix alias and a remote alias both resolve inside a project helper");
  assert.ok(r.committed.includes("/helper.ts") && r.committed.includes("/lib/x.ts"), `snapshots for the helper and its alias target: ${r.committed}`);
  assert.ok(r.committed.some((id: string) => id === `${HOST}/util.ts`));
});

test("DENOC-002 relative imports resolve against the redirected URL", { skip }, () => {
  const r = scenario("redirectRelative");
  assert.equal(r.m, 2);
  assert.equal(r.requests["/v1/dep.ts"], 1);
  assert.equal(r.requests["/old/dep.ts"], undefined, "./dep.ts must not resolve against the pre-redirect URL");
});

test("DENOC-002 redirect and target are one instance", { skip }, () => {
  const r = scenario("oneInstance");
  assert.equal(r.same, true, "importing the redirecting URL and its target gives one module instance");
  assert.equal(r.innerSame, true, "a module importing both sees one instance");
});

test("DENOC-002 remote import.meta.url is its URL", { skip }, () => {
  const r = scenario("importMeta");
  assert.equal(r.u, `${HOST}/m.ts`);
  assert.equal(r.main, false);
  assert.equal(r.f, null, "import.meta.filename is undefined for a remote module");
  assert.equal(r.d, null, "import.meta.dirname is undefined for a remote module");
  assert.equal(r.literal, "import.meta.url", "a string that spells import.meta.url is untouched");
});

test("DENOC-002 remote importing file: fails as Deno", { skip }, () => {
  const r = scenario("remoteToLocal");
  assert.equal(r.ok, false);
  assert.match(r.message, /Remote modules are not allowed to import local modules\. Consider using a dynamic import instead\./);
  assert.match(r.message, /file:\/\/\/etc\/some-local\.ts/, "names the local URL");
  assert.equal(r.committed, 0);
});

test("DENOC-002 remote absolute path resolves against its URL", { skip }, () => {
  const r = scenario("remoteAbsolute");
  assert.equal(r.z, "from-remote-root");
  assert.equal(r.requests["/abs/z.ts"], 1, "the absolute path was fetched from the remote host, not read from disk");
});

test("DENOC-002 https importing http fails", { skip }, () => {
  const r = scenario("httpsToHttp");
  assert.equal(r.ok, false);
  assert.match(r.message, /Modules imported via https are not allowed to import http modules\./);
  assert.match(r.message, /http:\/\/fx\.test\/x\.ts/);
  assert.equal(r.requests["/x.ts"], undefined, "refused before any fetch");
});

test("DENOC-003 jsr meta integrity and manifest checksums", { skip }, () => {
  const r = scenario("jsrIntegrity");
  assert.equal(r.v, "jsr-1.0.0", "a matching lock integrity loads");
  assert.equal(r.badIntegrity.ok, false);
  assert.match(r.badIntegrity.message, /integrity check failed for .*1\.0\.0_meta\.json/, "meta integrity must match the lock");
  assert.equal(r.tamperedFile.ok, false);
  assert.match(r.tamperedFile.message, /integrity check failed for .*\/1\.0\.0\/mod\.ts/, "every jsr file must match its manifest checksum, with no lock at all");
});

test("DENOC-003 loader prepare fails a locked URL that redirects", { skip }, () => {
  const r = scenario("lockedRedirect");
  assert.equal(r.ok, false);
  assert.match(r.message, /integrity check failed for .*\/a\.ts.*Redirect to .*\/b\.ts/);
  assert.equal(r.committed, 0);
});

test("DENOC-004 lock pin wins", { skip }, () => {
  const r = scenario("jsrPin");
  assert.equal(r.ranged, "1.0.0", "the lock pins ^1 to 1.0.0 although 1.1.0 exists");
  assert.equal(r.metaFetched, false, "a pinned version needs no meta.json");
});

test("DENOC-004 unranged specifier uses the @* pin", { skip }, () => {
  assert.equal(scenario("jsrPin").unranged, "1.0.0");
});

test("DENOC-004 highest non-yanked match, prerelease rules", { skip }, () => {
  const r = scenario("jsrPick");
  assert.equal(r["^1"], "1.2.0", "1.3.0 is yanked");
  assert.equal(r["*"], "1.2.0", "* means stable only");
  assert.equal(r["2.0.0-rc.1"], "2.0.0-rc.1", "a range that names a prerelease may pick it");
  assert.equal(r["1.0.0"], "1.0.0");
  assert.equal(r.none.ok, false);
  assert.match(r.none.message, /jsr:@fx\/pkg@\^3/, "no match names the specifier");
  assert.match(r.none.message, /1\.2\.0/, "and the versions seen");
});

test("DENOC-004 jsr file importing jsr:/ and jsr: forms", { skip }, () => {
  assert.deepEqual(scenario("jsrForms").all, ["b-colors", "c-1.0.3", "local"]);
});

test("DENOC-005 helper npm: installs the lock pin exactly", { skip }, () => {
  const r = scenario("npmLockPin");
  assert.deepEqual(r.calls, [{ pkg: { name: "fx-pkg", range: "16.0.0" }, opts: { ignoreScripts: true } }], "npm:fx-pkg pinned @* installs fx-pkg@16.0.0 with ignoreScripts");
  assert.equal(r.v, "fx-pkg@16.0.0");
});

test("DENOC-005 per-lock install dir from the lock graph, --ignore-scripts", { skip }, () => {
  const r = scenario("npmPerLock");
  const lock = parseDenoLock(readFileSync(r.lockPath, "utf8"), r.lockPath, { mtimeMs: 0, size: 0 });
  const dir = join(r.cacheDir, "deno-lock", npmGraphHash(lock));
  assert.equal(r.runs.length, 1, "one install for the whole graph, reused for the second import");
  assert.equal(r.runs[0].cwd, dir);
  assert.ok(r.runs[0].args.includes("--ignore-scripts"));
  assert.equal(r.runs[0].args[0], "install");
  assert.deepEqual(r.runs[0].packageJson.dependencies, { "fx-pkg": "16.0.0" });
  assert.deepEqual(r.runs[0].packageJson.overrides, { "fx-pkg": "16.0.0" });
  assert.ok(existsSync(join(dir, ".complete")), "the marker is written last");
  assert.deepEqual(r.v, ["fx-pkg@16.0.0", "fx-pkg@16.0.0"]);
  assert.equal(r.sub, "fx-pkg@16.0.0/sub", "a subpath resolves through the package's exports");
});

test("DENOC-005 installed version mismatch fails naming both", { skip }, () => {
  const r = scenario("npmMismatch");
  assert.equal(r.result.ok, false);
  assert.match(r.result.message, /16\.0\.1/);
  assert.match(r.result.message, /16\.0\.0/);
  assert.match(r.result.message, /fx-pkg/);
});

test("DENOC-005 no lock: bun add --exact --ignore-scripts", { skip }, () => {
  const r = scenario("npmNoLock");
  assert.equal(r.v, "fx-pkg@16.2.0");
  assert.equal(r.runs.length, 1);
  const { args } = r.runs[0];
  assert.deepEqual([args[0], ...args.filter((a: string) => a.startsWith("--"))].sort(), ["--exact", "--ignore-scripts", "--silent", "add"].sort());
  assert.match(args[args.length - 1], /@npm:fx-pkg@\^16$/, "the range as written");
});

test("DENOC-005 multi-version lock graph installs each pinned version", { skip }, () => {
  const r = scenario("multiVersionInstall");
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(r.multiVersion, ["child"]);
  assert.deepEqual(r.unexpressible, []);
  assert.equal(r.p1, "1.0.0", "nested override forces p1's child to the locked version although its own dependency names the newest");
  assert.equal(r.p2, "2.0.0");
});

test("DENOC-005 an installed transitive version not in the lock fails naming it", { skip }, () => {
  const r = scenario("npmTransitiveNotInLock");
  assert.equal(r.result.ok, false, "the import must fail");
  assert.match(r.result.message, /child@2\.0\.0 \(lock: 1\.0\.0\)/);
});

test("DENOC-006 a hung fetch times out naming the URL and the next import works", { skip }, () => {
  const r = scenario("hungFetch", 30_000);
  assert.equal(r.first.ok, false);
  assert.match(r.first.message, /fx\.test\/hang\.ts/, "names the URL");
  assert.match(r.first.message, /no response within/);
  assert.equal(r.ok, 7, "a later prepare of another module succeeds");
});

test("DENOC-006 a queued prepare whose signal aborts rejects without waiting for the lock", { skip }, () => {
  const r = scenario("queuedAbort", 30_000);
  assert.equal(r.queued.ok, false);
  assert.equal(r.queued.name, "AbortError");
  assert.equal(r.holder, true, "the session holding the lock still completes");
  assert.equal(r.requests["/b.ts"], undefined, "the aborted prepare never ran");
});

test("DENOC-005 no other install", { skip }, () => {
  const r = scenario("noOtherInstall");
  assert.equal(r.ok, true, "node: and bun: specifiers pass through");
  assert.equal(r.unmapped, "lodash", "an unmapped bare specifier is left to Bun, with no install");
});

test("DENOC-006 child fetch fails then succeeds on retry", { skip }, () => {
  const r = scenario("retryAfterFailure");
  assert.equal(r.first.ok, false);
  assert.match(r.first.message, /fx\.test\/b\.ts/, "names the failing URL");
  assert.equal(r.committedAfterFailure, 0, "a failed session commits nothing");
  assert.equal(r.h, 21);
});

test("DENOC-006 abort mid-graph then retry", { skip }, () => {
  const r = scenario("abortMidGraph");
  assert.equal(r.first.ok, false);
  assert.match(r.first.name, /Abort/);
  assert.equal(r.committedAfterAbort, 0);
  assert.equal(r.h, 2);
});

test("DENOC-006 cycle across a failure", { skip }, () => {
  const r = scenario("cycleAcrossFailure");
  assert.equal(r.first.ok, false);
  assert.equal(r.committedAfterFailure, 0, "the cyclic modules that built are not committed either");
  assert.equal(r.value, 42);
});

test("DENOC-006 edit between prepare and load serves the snapshot", { skip }, () => {
  assert.equal(scenario("editBetween").h, "prepared");
});

test("DENOC-006 node_modules under the config dir is not intercepted", { skip }, () => {
  const r = scenario("nodeModules");
  assert.equal(r.h, "native-node-module");
  assert.ok(!r.committed.some((id: string) => id.includes("node_modules")), `node_modules files are never walked: ${r.committed}`);
});

test("DENOC-006 sessions do not interleave", { skip }, () => {
  const { order } = scenario<{ order: string[] }>("sessionsSerialized");
  assert.deepEqual(order.map((url) => url[1]), ["a", "a", "b", "b"], `one session finishes before the next starts: ${order}`);
});

test("DENOC-007 local JSON with type json", { skip }, () => {
  assert.equal(scenario("localJson").answer, 42);
});

test("DENOC-007 remote JSON default export only", { skip }, () => {
  const r = scenario("remoteJson");
  assert.deepEqual(r.keys, ["default"]);
  assert.deepEqual(r.k, [1, 2]);
});

test("DENOC-007 failed literal dynamic import does not fail the static import", { skip }, () => {
  const r = scenario("dynFailStatic");
  assert.equal(r.prepared, true);
  assert.equal(r.ok, "static-ok");
  assert.ok(r.committed.includes("/helper.ts") && r.committed.includes("/other.ts"));
  assert.ok(!r.committed.some((id: string) => id.includes("never.ts")));
  assert.ok(r.logs.some((line: string) => line.includes(`${HOST}/never.ts`)), `the dropped optional import is logged with its URL: ${r.logs}`);
});

test("DENOC-007 that import() rejects naming the URL when it runs", { skip }, () => {
  const r = scenario("dynRejects");
  assert.equal(r.first.ok, false);
  assert.match(r.first.message, /fx\.test\/never\.ts/);
});

test("DENOC-007 reachable literal dynamic import is prefetched", { skip }, () => {
  const r = scenario("dynPrefetch");
  assert.equal(r.value, "lazy-inner!", "the import() ran with the server down, from the prepared snapshot");
  assert.equal(r.requestsBefore["/lazy.ts"], 1);
  assert.equal(r.requestsBefore["/inner.ts"], 1);
  assert.deepEqual(r.requestsAfter, r.requestsBefore, "no request at import() time");
});

test("DENOC-007 symlinked helper goes through the loader", { skip }, () => {
  const r = scenario("symlinkHelper");
  assert.equal(r.doubled, 10, "the alias import inside the symlinked file was rewritten");
  assert.ok(r.url.endsWith("/proj/linked/h.ts") && !r.url.includes("shared"), `url is the link path: ${r.url}`);
  assert.equal(r.file, "/proj/linked/h.ts");
  assert.equal(r.dir, "/proj/linked");
  assert.ok(r.committed.includes("/proj/linked/h.ts"), `identity is the link path: ${r.committed}`);
});

test("DENOC-007 config dir reached through a symlinked prefix still serves project files", { skip }, () => {
  const r = scenario("configViaLink");
  assert.equal(r.y, 8);
  assert.ok(r.committed.some((id: string) => id.endsWith("/proj/helper.ts")), r.committed.join());
});

test("DENOC-019 loader refuses a macro import", { skip }, () => {
  const r = scenario("macroRefused");
  assert.equal(r.r.ok, false, "macros: false makes the build fail instead of running the macro");
});

test("DENOC-020 NODE_ENV stays live in loaded modules", { skip }, () => {
  assert.equal(scenario("nodeEnv").value, "set-after-load");
});

test("DENOC-002 loaded module output: stack line, typeof exports, redeclared exports, no-import file", { skip }, () => {
  const r = scenario("stackAndGlobals");
  assert.equal(r.t, "undefined", "free `exports` behaves as in Deno (CJS_GLOBALS_SUFFIX)");
  assert.match(r.stackLine, /at boom \(.*\/helper\.ts:2:\d+\)/, "the stack shows the module path and the original line");
  assert.deepEqual(r.redeclared, [1, "object"], "a module that declares its own `exports` is retried without the suffix");
  assert.equal(r.noModule, 1, "a file with no import/export is ESM and runs once");
});
