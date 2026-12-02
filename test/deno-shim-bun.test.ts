// The bun-compat `Deno` shim, exercised in a Bun subprocess (Bun is on PATH inside make). DENOC-008..012, 020
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createDenoShim, NOT_SUPPORTED_SUFFIX, SHIM_TARGET } from "../runtime/deno-compat.mjs";
import { IMPLEMENTED_MEMBERS } from "../runtime/deno-members.mjs";

const REPO = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const SHIM_URL = new URL("../runtime/deno-compat.mjs", import.meta.url).href;
const MEMBERS_URL = new URL("../runtime/deno-members.mjs", import.meta.url).href;
const BUN_FLAGS = ["--no-install", "--no-env-file", "--no-macros"];
const RUN_TIMEOUT_MS = 60_000;
const NOT_SUPPORTED_CLASS = "NotSupported";
const STUB_EXPECTED_MESSAGE = (member: string): string => `Deno.${member} ${NOT_SUPPORTED_SUFFIX}`;

interface BunResult {
  status: number | null;
  stdout: string;
  stderr: string;
  json: any;
}

/** Runs `body` (ESM, with `Deno` installed as the bun-compat shim) in Bun; the last stdout line is JSON. */
function bun(t: TestContext, body: string, opts: { env?: Record<string, string>; args?: string[] } = {}): BunResult {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "deno-shim-bun-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "script.mjs");
  fs.writeFileSync(
    file,
    `import { createDenoShim, SHIM_TARGET } from ${JSON.stringify(SHIM_URL)};
globalThis.Deno = createDenoShim({ jupyter: {}, target: SHIM_TARGET.bunCompat });
${body}`,
  );
  const r = spawnSync("bun", [...BUN_FLAGS, file, ...(opts.args ?? [])], {
    cwd: REPO,
    encoding: "utf8",
    timeout: RUN_TIMEOUT_MS,
    env: { ...process.env, ...opts.env },
  });
  const lastLine = (r.stdout ?? "").trim().split("\n").pop() ?? "";
  let json: unknown;
  try {
    json = JSON.parse(lastLine);
  } catch {
    json = undefined;
  }
  return { status: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "", json };
}

const attemptSource = `const attempt = (fn) => { try { return { ok: fn() }; } catch (e) { return { error: { name: e.name, message: e.message, cls: e.constructor.name, isNotSupported: e instanceof Deno.errors.NotSupported } }; } };`;

test("DENOC-009 stub throws NotSupported naming the member", (t) => {
  const r = bun(
    t,
    `${attemptSource}
console.log(JSON.stringify({
  serve: attempt(() => Deno.serve()),
  nested: attempt(() => Deno.stdin.setRaw(true)),
  prototypeMethod: attempt(() => Deno.FsFile.prototype.lock.call({})),
  test: attempt(() => Deno.test("x", () => {})),
  typeofServe: typeof Deno.serve,
  ownKey: Object.keys(Deno).includes("serve"),
  ownProperty: Object.getOwnPropertyDescriptor(Deno, "serve") !== undefined,
}));`,
  );
  assert.equal(r.json.serve.error.cls, NOT_SUPPORTED_CLASS);
  assert.equal(r.json.serve.error.isNotSupported, true);
  assert.equal(r.json.serve.error.message, STUB_EXPECTED_MESSAGE("serve"));
  assert.equal(r.json.nested.error.message, STUB_EXPECTED_MESSAGE("stdin.setRaw"));
  assert.equal(r.json.prototypeMethod.error.message, STUB_EXPECTED_MESSAGE("FsFile.prototype.lock"));
  assert.equal(r.json.test.error.message, STUB_EXPECTED_MESSAGE("test"));
  assert.equal(r.json.typeofServe, "function");
  assert.equal(r.json.ownKey, true);
  assert.equal(r.json.ownProperty, true, r.stderr);
});

test("DENOC-009 aliased call names the member", (t) => {
  const r = bun(
    t,
    `${attemptSource}
const { serve } = Deno;
const fn = Deno.listen;
console.log(JSON.stringify({ serve: attempt(() => serve()), listen: attempt(() => fn()) }));`,
  );
  assert.equal(r.json.serve.error.message, STUB_EXPECTED_MESSAGE("serve"));
  assert.equal(r.json.listen.error.message, STUB_EXPECTED_MESSAGE("listen"));
});

test("DENOC-009 stub class extendable, construct throws", (t) => {
  const r = bun(
    t,
    `${attemptSource}
class Callback extends Deno.UnsafeCallback {}
console.log(JSON.stringify({
  defined: typeof Callback === "function",
  construct: attempt(() => new Callback()),
  direct: attempt(() => new Deno.HttpClient()),
  process: attempt(() => new Deno.Process()),
}));`,
  );
  assert.equal(r.json.defined, true);
  assert.equal(r.json.construct.error.message, STUB_EXPECTED_MESSAGE("UnsafeCallback"));
  assert.equal(r.json.direct.error.message, STUB_EXPECTED_MESSAGE("HttpClient"));
  assert.equal(r.json.process.error.message, STUB_EXPECTED_MESSAGE("Process"));
});

test("DENOC-009 every oracle member is implemented or stubbed", (t) => {
  const r = bun(
    t,
    `import { DENO_MEMBERS } from ${JSON.stringify(MEMBERS_URL)};
const resolve = (path) => {
  let target = Deno;
  const parts = path.split(".");
  for (const part of parts.slice(0, -1)) target = target?.[part];
  const last = parts[parts.length - 1];
  for (let holder = target; holder != null; holder = Object.getPrototypeOf(holder)) {
    if (Object.getOwnPropertyDescriptor(holder, last) !== undefined) return true;
  }
  return false;
};
console.log(JSON.stringify({ count: DENO_MEMBERS.length, missing: DENO_MEMBERS.filter((p) => !resolve(p)) }));`,
  );
  assert.ok(r.json.count > 100, r.stderr);
  assert.deepEqual(r.json.missing, []);
});

test("DENOC-008 FsFile extendable at module init", (t) => {
  const r = bun(
    t,
    `class Mine extends Deno.FsFile {}
const file = Deno.openSync(import.meta.path, { read: true });
const info = { extendable: Object.getPrototypeOf(Mine) === Deno.FsFile, instance: file instanceof Deno.FsFile, stdoutIsTerminal: typeof Deno.stdout.isTerminal };
file.close();
console.log(JSON.stringify(info));`,
  );
  assert.deepEqual(r.json, { extendable: true, instance: true, stdoutIsTerminal: "function" });
});

test("DENOC-011 Command child is not detached: same process group", (t) => {
  const r = bun(
    t,
    `const text = (o) => new TextDecoder().decode(o.stdout).trim();
const parent = Number(text(new Deno.Command("ps", { args: ["-o", "pgid=", "-p", String(process.pid)] }).outputSync()));
const child = Number(text(new Deno.Command("sh", { args: ["-c", "ps -o pgid= -p $$"] }).outputSync()));
console.log(JSON.stringify({ parent, child }));`,
  );
  assert.ok(r.json, r.stderr);
  assert.ok(Number.isInteger(r.json.parent) && r.json.parent > 0);
  assert.equal(r.json.child, r.json.parent);
});

test("DENOC-012 Deno.exit ends the process with the code like process.exit", (t) => {
  const viaDeno = bun(t, `Deno.exit(9);`);
  const viaProcess = bun(t, `process.exit(9);`);
  const viaExitCode = bun(t, `Deno.exitCode = 4; Deno.exit();`);
  assert.equal(viaDeno.status, 9);
  assert.equal(viaDeno.status, viaProcess.status);
  assert.equal(viaExitCode.status, 4);
});

test("DENOC-020 Deno.args is empty", (t) => {
  const r = bun(t, `console.log(JSON.stringify({ args: Deno.args }));`, { args: ["--cdpk-config", "abc"] });
  assert.deepEqual(r.json, { args: [] });
});

test("DENOC-020 Command env is the runtime env plus opts.env", (t) => {
  const r = bun(
    t,
    `const lines = (o) => new TextDecoder().decode(o.stdout).split("\\n").filter(Boolean);
process.env.DENOC_LATE = "late";
delete process.env.DENOC_STARTUP;
const merged = lines(new Deno.Command("/usr/bin/env", { env: { DENOC_OPT: "opt", DENOC_STARTUP2: "override" } }).outputSync());
const cleared = lines(new Deno.Command("/usr/bin/env", { clearEnv: true, env: { DENOC_OPT: "opt" } }).outputSync());
console.log(JSON.stringify({ merged, cleared }));`,
    { env: { DENOC_STARTUP: "startup", DENOC_STARTUP2: "original" } },
  );
  assert.ok(r.json, r.stderr);
  assert.ok(r.json.merged.includes("DENOC_LATE=late"), "runtime env changes reach the child");
  assert.ok(!r.json.merged.some((l: string) => l.startsWith("DENOC_STARTUP=")), "deleted variables stay deleted");
  assert.ok(r.json.merged.includes("DENOC_OPT=opt"));
  assert.ok(r.json.merged.includes("DENOC_STARTUP2=override"));
  assert.deepEqual(r.json.cleared, ["DENOC_OPT=opt"]);
});

test("DENOC-008 IMPLEMENTED_MEMBERS equals the shim's real members", (t) => {
  const r = bun(
    t,
    `import { realMemberPaths } from ${JSON.stringify(SHIM_URL)};
console.log(JSON.stringify(realMemberPaths(Deno)));`,
  );
  assert.ok(Array.isArray(r.json), r.stderr);
  assert.deepEqual([...r.json].sort(), [...(IMPLEMENTED_MEMBERS as string[])].sort());
});

test("DENOC-008 node target keeps today's shape: no stubs, no bun-only members", () => {
  const node = createDenoShim({ jupyter: {} }) as unknown as Record<string, unknown>;
  assert.equal(SHIM_TARGET.node, "node");
  assert.equal("serve" in node, false);
  assert.equal("Command" in node, false);
  assert.equal(typeof node.readTextFile, "function");
});

test("DENOC-008 Command uid, gid and windowsRawArguments throw TypeError naming the option", (t) => {
  const r = bun(
    t,
    `${attemptSource}
const run = (options) => attempt(() => new Deno.Command("true", options).outputSync());
console.log(JSON.stringify({ uid: run({ uid: 1 }), gid: run({ gid: 1 }), raw: run({ windowsRawArguments: true }) }));`,
  );
  for (const option of ["uid", "gid", "windowsRawArguments"]) {
    const key = option === "windowsRawArguments" ? "raw" : option;
    assert.equal(r.json[key].error.cls, "TypeError", r.stderr);
    assert.match(r.json[key].error.message, new RegExp(option));
  }
});

test("DENOC-018 stdin reads see EOF and leave the runtime's fd 0 (the host's reply pipe) alone", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "deno-shim-bun-stdin-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "stdin.mjs");
  fs.writeFileSync(
    file,
    `import { createDenoShim, SHIM_TARGET } from ${JSON.stringify(SHIM_URL)};
const Deno = createDenoShim({ jupyter: {}, target: SHIM_TARGET.bunCompat });
const buf = new Uint8Array(4);
const async = await Deno.stdin.read(buf);
const sync = Deno.stdin.readSync(buf);
const empty = await Deno.stdin.read(new Uint8Array(0));
const chunk = await Deno.stdin.readable.getReader().read();
const raw = require("node:fs").readFileSync(0, "utf8");
console.log(JSON.stringify({ async, sync, empty, done: chunk.done, raw }));`,
  );
  const r = spawnSync("bun", [...BUN_FLAGS, file], { cwd: REPO, encoding: "utf8", timeout: RUN_TIMEOUT_MS, input: "reply\n" });
  assert.deepEqual(JSON.parse(r.stdout.trim().split("\n").pop() ?? ""), { async: null, sync: null, empty: 0, done: true, raw: "reply\n" }, r.stderr);
});

test("DENOC-009 Deno.permissions.revoke is a stub naming the member", (t) => {
  const r = bun(
    t,
    `${attemptSource}
console.log(JSON.stringify({
  revoke: attempt(() => Deno.permissions.revoke({ name: "net" })),
  revokeSync: attempt(() => Deno.permissions.revokeSync({ name: "net" })),
}));`,
  );
  assert.equal(r.json.revoke.error.message, STUB_EXPECTED_MESSAGE("permissions.revoke"));
  assert.equal(r.json.revokeSync.error.message, STUB_EXPECTED_MESSAGE("permissions.revokeSync"));
  assert.equal(r.json.revoke.error.isNotSupported, true);
});
