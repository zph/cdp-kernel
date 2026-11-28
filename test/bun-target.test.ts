// BunTarget against a real Bun (#7): the host side of the fd 3 channel,
// without a Jupyter frontend. test/e2e.py's bun variant covers the kernel
// end to end.
import { test } from "node:test";
import assert from "node:assert/strict";
import { BunTarget, bunLaunchCommand, CDPK_CONFIG_ARG, RESTART_NOTE } from "../src/bun-target.ts";
import { TESTED_BUN_VERSION } from "../src/bun-version.ts";
import { Interrupted, type TargetEvents, type TargetMessage } from "../src/target.ts";
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { hasBun } from "./bun.ts";
import { loadTypeStripper } from "../src/transform.ts";
import { startFixtureServer } from "./deno-fixture-server.ts";
import { denoProjectFor } from "../src/kernel.ts";

await loadTypeStripper("esbuild");

type Event = { stream: string; text: string } | { message: TargetMessage } | { exit: number | null; note?: string; reason?: string };

async function launch(t: { after(fn: () => void): void }) {
  const events: Event[] = [];
  const handlers: TargetEvents = {
    stream: (stream, text) => void events.push({ stream, text }),
    message: (message) => void events.push({ message }),
    exit: (exit, note, reason) => void events.push({ exit, note, reason }),
  };
  const target = await BunTarget.launch(handlers);
  t.after(() => target.kill());
  const run = async (cell: string) => {
    const result = await target.evaluate(target.transform(cell, {}));
    await target.flush();
    return result;
  };
  return { target, events, run };
}

const skip = !hasBun();

const STARTED_POLL_MS = 10;

// Resolves once the cell's "started" stream text has reached the host.
// Fails if the cell settles without ever printing it.
async function started(events: Event[], cell: Promise<unknown>): Promise<void> {
  let settled = false;
  cell.then(() => void (settled = true), () => void (settled = true));
  while (!events.some((e) => "stream" in e && e.text.includes("started"))) {
    assert.ok(!settled, "the cell ended before it printed started");
    await new Promise((r) => setTimeout(r, STARTED_POLL_MS));
  }
}

test("bunLaunchCommand runs the bootstrap with bun, or the given executable", () => {
  assert.equal(bunLaunchCommand("/r/bootstrap.mjs").cmd, "bun");
  assert.equal(bunLaunchCommand("/r/bootstrap.mjs", "/opt/bun").cmd, "/opt/bun");
  assert.equal(bunLaunchCommand("/r/bootstrap.mjs").args.at(-1), "/r/bootstrap.mjs");
});

test("launch reports Bun's version and engine", { skip }, async (t) => {
  const { target } = await launch(t);
  assert.match(target.versions.runtime, /^\d+\.\d+\.\d+/);
  assert.match(target.versions.engine, /^JavaScriptCore/);
  assert.equal(target.runtime, "bun");
});

test("cells share state, and results come back as handles", { skip }, async (t) => {
  const { target, run } = await launch(t);
  assert.deepEqual((await run("const a: number = 40")).result, { type: "undefined" });
  const { result } = await run("a + 2");
  assert.equal(result.type, "number");
  assert.equal(typeof result.objectId, "string");
  assert.ok((await target.propertyNames("globalThis")).includes("a"));
  assert.deepEqual(await target.lexicalNames(), []);
});

test("stdout and display messages arrive in the order the cell made them", { skip }, async (t) => {
  const { events, run } = await launch(t);
  await run('console.log("before"); await jupyter.display(jupyter.md`mid`); console.log("after")');
  const order = events.flatMap((e) =>
    "stream" in e ? [e.text] : "message" in e && e.message.kind === "iopub" ? [e.message.msg_type] : []
  );
  assert.deepEqual(order.join(""), "before\ndisplay_dataafter\n");
});

test("a thrown error is described by name, message and stack", { skip }, async (t) => {
  const { target, run } = await launch(t);
  const { exceptionDetails } = await run("throw new RangeError('out')");
  assert.ok(exceptionDetails?.exception);
  const described = await target.describeError(exceptionDetails.exception);
  assert.equal(described.name, "RangeError");
  assert.equal(described.message, "out");
  assert.match(described.stack, /RangeError: out/);
});

test("every thrown error's stack names it, though Bun sometimes records a bare header", { skip }, async (t) => {
  const { target, run } = await launch(t);
  // Bun leaves out the name and message on about one throw in twenty (#216).
  for (let i = 0; i < 60; i++) {
    const { exceptionDetails } = await run(`throw new TypeError('boom ${i}')`);
    assert.ok(exceptionDetails?.exception);
    assert.match((await target.describeError(exceptionDetails.exception)).stack, new RegExp(`^TypeError: boom ${i}\n`), `throw ${i}`);
  }
  // What Bun records then, made by hand.
  const { exceptionDetails } = await run("const e = new TypeError('made'); e.stack = 'Error\\n    at cell'; throw e");
  assert.ok(exceptionDetails?.exception);
  assert.equal((await target.describeError(exceptionDetails.exception)).stack, "TypeError: made\n    at cell");
});

test("interrupting an awaiting cell abandons it and keeps the session", { skip }, async (t) => {
  const { target, events, run } = await launch(t);
  await run("globalThis.kept = 'state'");
  const pending = target.evaluate(target.transform("console.log('started'); await new Promise(() => {})", {}));
  await started(events, pending);
  await target.interrupt();
  await assert.rejects(pending, Interrupted);
  const { result } = await run("kept");
  assert.equal(result.type, "string");
  assert.ok(!events.some((e) => "exit" in e), "bun kept running");
});

test("interrupting a busy cell stops bun and says why", { skip }, async (t) => {
  const { target, events } = await launch(t);
  const pending = target.evaluate(target.transform("console.log('started'); while (true) {}", {}));
  await started(events, pending);
  await target.interrupt();
  await assert.rejects(pending, Interrupted);
  assert.deepEqual(events.find((e) => "exit" in e), { exit: null, note: RESTART_NOTE, reason: "interrupt" });
});

test("comm messages reach registered targets", { skip }, async (t) => {
  const { target, run } = await launch(t);
  await run('jupyter.comm.registerTarget("t", () => {}); jupyter.comm.registerTarget("bad", () => { throw new Error("no") })');
  assert.deepEqual(await target.dispatchComm("comm_open", { comm_id: "c1", target_name: "t", data: {} }, {}, []), {
    handled: true,
  });
  assert.deepEqual(await target.dispatchComm("comm_open", { comm_id: "c2", target_name: "none", data: {} }, {}, []), {
    handled: false,
  });
  const failed = await target.dispatchComm("comm_open", { comm_id: "c3", target_name: "bad", data: {} }, {}, []);
  assert.ok("error" in failed && failed.error.message === "no", JSON.stringify(failed));
});

test("prompt() blocks on stdin for the host's reply", { skip }, async (t) => {
  const { target, events, run } = await launch(t);
  const result = target.evaluate(target.transform("prompt('Name?')", {}));
  for (let i = 0; i < 100 && !events.some((e) => "message" in e && e.message.kind === "input_request"); i++) {
    await new Promise((r) => setTimeout(r, 20));
  }
  target.replyInput("Ada");
  assert.equal((await result).result.type, "string");
  await run("1");
});

// Bun queues writes to a non-blocking pipe for its event loop, which
// prompt()'s blocking read stops (#180).
for (const write of ["process.stdout.write", "console.log", "console.error"]) {
  test(`prompt() after ${write} of more than the pipe holds gets its reply`, { skip }, async (t) => {
    const { target, events, run } = await launch(t);
    await run(`jupyter.broadcast("warm", {})`); // stdout and stderr now exist
    const result = target.evaluate(target.transform(`${write}("x".repeat(300_000) + "\\n"); prompt("Name?")`, {}));
    for (let i = 0; i < 250 && !events.some((e) => "message" in e && e.message.kind === "input_request"); i++) {
      await new Promise((r) => setTimeout(r, 20));
    }
    const chars = () => events.reduce((n, e) => n + ("text" in e ? e.text.replaceAll(/\x1b\[cdpk:\d+m?\]\x1b/g, "").length : 0), 0);
    assert.ok(events.some((e) => "message" in e && e.message.kind === "input_request"), `no input_request after ${chars()} chars`);
    // The output came before the request, not after it.
    assert.ok(chars() >= 300_001, `${chars()} chars before the input_request`);
    target.replyInput("Ada");
    assert.equal((await result).result.type, "string");
  });
}

test("BUNK-040: bun is launched with auto-install disabled", () => {
  assert.deepEqual(bunLaunchCommand("/r/bootstrap.mjs").args, ["--no-install", "/r/bootstrap.mjs"]);
  assert.deepEqual(bunLaunchCommand("/r/bootstrap.mjs", "/opt/bun"), { cmd: "/opt/bun", args: ["--no-install", "/r/bootstrap.mjs"] });
});

test("BUNK-027: the marker nonce reaches no child process: not its environment, argv or fd 3", { skip }, async (t) => {
  const nonce = "a1b2c3d4e5f60718";
  const texts: string[] = [];
  const target = await BunTarget.launch({
    stream: (_name, text) => void texts.push(text),
    message: () => {},
    exit: () => {},
  }, { markerNonce: nonce });
  t.after(() => target.kill());
  const cell = 'const r = Bun.spawnSync(["sh", "-c", "env; echo ARGV $0 $*; (echo x >&3) 2>&1 || echo FD3-CLOSED"]);' +
    "console.log(new TextDecoder().decode(r.stdout) + new TextDecoder().decode(r.stderr))";
  await target.evaluate(target.transform(cell, {}));
  await target.flush();
  const out = texts.join("");
  assert.match(out, /FD3-CLOSED/);
  assert.match(out, /ARGV/);
  assert.ok(!out.includes(nonce), "a child saw the nonce");
});

test("BUNK-018: a cell whose runtime exits gets RuntimeExited naming the code, or the signal", { skip }, async (t) => {
  const { target, events } = await launch(t);
  await assert.rejects(target.evaluate(target.transform("process.exit(3)", {})), (err: Error) => {
    assert.equal(err.name, "RuntimeExited");
    assert.match(err.message, /\b3\b/);
    return true;
  });
  assert.ok(events.some((e) => "exit" in e));

  const second = await launch(t);
  const hanging = second.target.evaluate(second.target.transform('console.log("started PID " + process.pid); await new Promise(() => {})', {}));
  await started(second.events, hanging);
  const text = second.events.map((e) => ("text" in e ? e.text : "")).join("");
  process.kill(Number(/PID (\d+)/.exec(text)![1]), "SIGKILL");
  await assert.rejects(hanging, (err: Error) => err.name === "RuntimeExited" && /SIGKILL/.test(err.message));
});

test("BUNK-022: a runtime that dies between a gated marker and its message still ends the cell and reports the exit", { skip: process.platform === "win32" }, async (t) => {
  const fake = fakeBun();
  const texts: string[] = [];
  let exits = 0;
  const target = await BunTarget.launch({ stream: (_n, text) => void texts.push(text), message: () => {}, exit: () => void exits++ }, { executable: fake });
  t.after(() => target.kill());
  await assert.rejects(target.evaluate("cell"), (err: Error) => err.name === "RuntimeExited");
  assert.equal(exits, 1);
  assert.match(texts.join(""), /partial output/);
});

test("BUNK-036: replies to a runtime whose stdin is closed are discarded, and the host keeps working", { skip }, async (t) => {
  const { target, run } = await launch(t);
  await run('(await import("node:fs")).default.closeSync(0)');
  const MAX_ROUNDS = 50;
  for (let round = 0; round < MAX_ROUNDS; round++) {
    target.replyInput("ignored");
    await run("1");
    const state = await target.diagnose!();
    if (Number(state.stdinErrors) > 0) break;
  }
  assert.ok(Number((await target.diagnose!()).stdinErrors) > 0, "no stdin error was observed");
  assert.equal((await run("40 + 2")).result.type, "number");
});

function fakeBun(env = ""): string {
  const dir = mkdtempSync(join(tmpdir(), "cdpk-fake-bun-"));
  const fake = join(dir, "bun");
  writeFileSync(fake, `#!/bin/sh\n${env} exec "${process.execPath}" "${fileURLToPath(new URL("./fixtures/fake-bun.mjs", import.meta.url))}"\n`);
  chmodSync(fake, 0o755);
  return fake;
}

test("BUNK-018: a runtime that dies on its own during an interrupt's ping is reported as RuntimeExited, not Interrupted", { skip: process.platform === "win32" }, async (t) => {
  // The interrupt must reach a cell the runtime already has: one sent during the pre-cell snapshot wait
  // interrupts the cell before it is dispatched (BUNK-038), which is not what this test is about.
  let evalSent!: () => void;
  const dispatched = new Promise<void>((resolve) => (evalSent = resolve));
  const trace = (event: string) => void (event === "eval-sent" && evalSent());
  const target = await BunTarget.launch(
    { stream: () => {}, message: () => {}, exit: () => {} },
    { executable: fakeBun("FAKE_BUN_MODE=exit-on-ping"), testHooks: { trace } },
  );
  t.after(() => target.kill());
  const cell = target.evaluate("cell");
  const settled = cell.then(() => null, (err: Error) => err);
  await dispatched;
  await target.interrupt();
  const err = await settled;
  assert.equal(err?.name, "RuntimeExited");
});

function psScript(body: string): string {
  const dir = mkdtempSync(join(tmpdir(), "cdpk-ps-"));
  const ps = join(dir, "ps");
  writeFileSync(ps, `#!/bin/sh\n${body}\n`);
  chmodSync(ps, 0o755);
  return ps;
}

for (const [what, psCommand] of [
  ["hangs", () => psScript("exec sleep 300")],
  ["is missing", () => join(tmpdir(), "cdpk-no-such-ps")],
] as const) {
  test(`BUNK-039: a busy cell is still stopped when ps ${what}`, { skip, timeout: 120_000 }, async (t) => {
    const events: Event[] = [];
    const target = await BunTarget.launch({
      stream: (stream, text) => void events.push({ stream, text }),
      message: () => {},
      exit: (exit, note, reason) => void events.push({ exit, note, reason }),
    }, { psCommand: psCommand() });
    t.after(() => target.kill());
    const pending = target.evaluate(target.transform('console.log("started"); while (true) {}', {}));
    await started(events, pending);
    await target.interrupt();
    await assert.rejects(pending, Interrupted);
    assert.ok(events.some((e) => "exit" in e && e.reason === "interrupt"));
  });
}

// --- Deno compat launch (DENOC-019, 020, 022) ---------------------------------------------------------------

const FAKE_BUN_SCRIPT = fileURLToPath(new URL("./fixtures/fake-bun.mjs", import.meta.url));

/**
 * A bun stand-in: answers --version from the `version` file (so a test can change it), records its argv and
 * environment, then acts as fake-bun.mjs, which reports `reportedBun` as versions.bun in ready.
 */
function recordingBun(version: string, reportedBun: string = version): { exe: string; dir: string; setVersion(v: string): void } {
  const dir = mkdtempSync(join(tmpdir(), "cdpk-rec-bun-"));
  const exe = join(dir, "bun");
  writeFileSync(join(dir, "version"), version + "\n");
  writeFileSync(
    exe,
    `#!/bin/sh
if [ "$1" = "--version" ]; then echo "$1" >> "${dir}/version-calls.txt"; cat "${dir}/version"; exit 0; fi
printf '%s\n' "$@" > "${dir}/args.txt"
env > "${dir}/env.txt"
FAKE_BUN_REPORTS_BUN="${reportedBun}" exec "${process.execPath}" "${FAKE_BUN_SCRIPT}"
`,
  );
  chmodSync(exe, 0o755);
  return { exe, dir, setVersion: (v) => writeFileSync(join(dir, "version"), v + "\n") };
}

const quietEvents: TargetEvents = { stream: () => {}, message: () => {}, exit: () => {} };

function withHostEnv(t: { after(fn: () => void): void }, changes: Record<string, string | undefined>): void {
  const saved = Object.fromEntries(Object.keys(changes).map((k) => [k, process.env[k]]));
  for (const [k, v] of Object.entries(changes)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  t.after(() => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });
}

function decodeConfig(args: string[]): Record<string, unknown> {
  const at = args.indexOf(CDPK_CONFIG_ARG);
  assert.ok(at >= 0 && at === args.length - 2, `${CDPK_CONFIG_ARG} <value> ends the argv: ${args.join(" ")}`);
  return JSON.parse(Buffer.from(args[at + 1], "base64url").toString("utf8"));
}

test("DENOC-020 compat launch: unchanged env, --no-env-file, --no-macros, --config, --cdpk-config", { skip: process.platform === "win32" }, async (t) => {
  withHostEnv(t, { NO_COLOR: "1", FORCE_COLOR: undefined, CDPK_VERSION: undefined });
  const { exe, dir } = recordingBun(TESTED_BUN_VERSION);
  const target = await BunTarget.launch(quietEvents, { executable: exe, compat: { configPath: null } });
  t.after(() => target.kill());
  const args = readFileSync(join(dir, "args.txt"), "utf8").trim().split("\n");
  assert.equal(args[0], "--no-install");
  assert.deepEqual(args.slice(1, 3), ["--no-env-file", "--no-macros"]);
  assert.match(args[3], /^--config=.*[\\/]runtime[\\/]bunfig-empty\.toml$/);
  assert.ok(existsSync(args[3].slice("--config=".length)), "the empty bunfig ships");
  assert.match(args[4], /bootstrap\.mjs$/);
  const config = decodeConfig(args);
  assert.equal(config.compat, true);
  assert.equal(typeof config.version, "string");
  const env = readFileSync(join(dir, "env.txt"), "utf8").split("\n");
  assert.ok(env.includes("NO_COLOR=1"), "NO_COLOR is kept");
  assert.ok(!env.some((l) => l.startsWith("FORCE_COLOR=")), "no FORCE_COLOR is added");
  assert.ok(!env.some((l) => l.startsWith("CDPK_")), "no CDPK_* is added");
});

test("DENOC-019 compat runtime has --no-macros", { skip: process.platform === "win32" }, async (t) => {
  const { exe, dir } = recordingBun(TESTED_BUN_VERSION);
  const target = await BunTarget.launch(quietEvents, { executable: exe, compat: { configPath: null } });
  t.after(() => target.kill());
  assert.ok(readFileSync(join(dir, "args.txt"), "utf8").split("\n").includes("--no-macros"));
});

test("DENOC-020 non-compat launch unchanged", { skip: process.platform === "win32" }, async (t) => {
  withHostEnv(t, { NO_COLOR: "1", FORCE_COLOR: undefined });
  const { exe, dir } = recordingBun(TESTED_BUN_VERSION);
  const target = await BunTarget.launch(quietEvents, { executable: exe });
  t.after(() => target.kill());
  const args = readFileSync(join(dir, "args.txt"), "utf8").trim().split("\n");
  assert.deepEqual(args.slice(0, 1), ["--no-install"]);
  assert.equal(args.length, 2);
  const env = readFileSync(join(dir, "env.txt"), "utf8").split("\n");
  assert.ok(env.includes("FORCE_COLOR=1"));
  assert.ok(!env.some((l) => l.startsWith("NO_COLOR=")));
  assert.ok(env.some((l) => l.startsWith("CDPK_VERSION=")));
  assert.ok(!existsSync(join(dir, "version-calls.txt")), "no version probe outside compat");
});

test("DENOC-020 no env var enables test hooks in the launch config", { skip: process.platform === "win32" }, async (t) => {
  withHostEnv(t, { CDPK_DENO_TEST_HOOKS: "/x/hooks.mjs", DENO_TEST_HOOKS: "/x/hooks.mjs", CDPK_TEST_HOOKS: "/x/hooks.mjs" });
  const { exe, dir } = recordingBun(TESTED_BUN_VERSION);
  const target = await BunTarget.launch(quietEvents, { executable: exe, compat: { configPath: null } });
  t.after(() => target.kill());
  const config = decodeConfig(readFileSync(join(dir, "args.txt"), "utf8").trim().split("\n"));
  assert.equal(config.testHooks, undefined);
});

test("DENOC-020 bunLaunchCommand adds the compat flags and the config argument only in compat", () => {
  const plain = bunLaunchCommand("/r/bootstrap.mjs", "/opt/bun");
  assert.deepEqual(plain.args, ["--no-install", "/r/bootstrap.mjs"]);
  const compat = bunLaunchCommand("/r/bootstrap.mjs", "/opt/bun", { bunfig: "/r/bunfig-empty.toml", config: "abc" });
  assert.deepEqual(compat.args, ["--no-install", "--no-env-file", "--no-macros", "--config=/r/bunfig-empty.toml", "/r/bootstrap.mjs", CDPK_CONFIG_ARG, "abc"]);
});

test("DENOC-022 compat refuses an untested Bun naming both versions", { skip: process.platform === "win32" }, async () => {
  const { exe, dir } = recordingBun("0.0.1");
  await assert.rejects(
    BunTarget.launch(quietEvents, { executable: exe, compat: { configPath: null } }),
    new Error(`DENOC-022: Bun 0.0.1 is not the tested Bun ${TESTED_BUN_VERSION}; install it or pass --allow-untested-bun`),
  );
  assert.ok(!existsSync(join(dir, "args.txt")), "no runtime was spawned");
});

test("DENOC-022 --allow-untested-bun starts it", { skip: process.platform === "win32" }, async (t) => {
  const { exe, dir } = recordingBun("0.0.1");
  const target = await BunTarget.launch(quietEvents, { executable: exe, compat: { configPath: null, allowUntestedBun: true } });
  t.after(() => target.kill());
  assert.ok(existsSync(join(dir, "args.txt")));
});

test("DENOC-022 the Bun version is re-checked on every runtime start", { skip: process.platform === "win32" }, async (t) => {
  const bun = recordingBun(TESTED_BUN_VERSION);
  const first = await BunTarget.launch(quietEvents, { executable: bun.exe, compat: { configPath: null } });
  t.after(() => first.kill());
  // The Bun on PATH is upgraded while the kernel host lives; the next runtime (respawn or restore) is refused.
  bun.setVersion("0.0.1");
  await assert.rejects(
    BunTarget.launch(quietEvents, { executable: bun.exe, compat: { configPath: null } }),
    new Error(`DENOC-022: Bun 0.0.1 is not the tested Bun ${TESTED_BUN_VERSION}; install it or pass --allow-untested-bun`),
  );
  assert.equal(readFileSync(join(bun.dir, "version-calls.txt"), "utf8").trim().split("\n").length, 2);
});

test("DENOC-022 a runtime reporting an untested versions.bun in ready is refused", { skip: process.platform === "win32" }, async () => {
  const bun = recordingBun(TESTED_BUN_VERSION, "0.0.1");
  await assert.rejects(
    BunTarget.launch(quietEvents, { executable: bun.exe, compat: { configPath: null } }),
    new Error(`DENOC-022: the runtime reports Bun 0.0.1, not the tested Bun ${TESTED_BUN_VERSION}; install it or pass --allow-untested-bun`),
  );
  const allowed = recordingBun(TESTED_BUN_VERSION, "0.0.1");
  const target = await BunTarget.launch(quietEvents, { executable: allowed.exe, compat: { configPath: null, allowUntestedBun: true } });
  target.kill();
});

/** Runs cells on a real compat Bun in `cwd`; resolves each cell's stdout and error text. */
async function compatLauncher(t: { after(fn: () => void): void }, cwd: string, configPath: string | null) {
  const out: string[] = [];
  const target = await BunTarget.launch(
    { stream: (_stream, text) => void out.push(text), message: () => {}, exit: () => {} },
    { cwd, compat: { configPath, allowUntestedBun: true } },
  );
  t.after(() => target.kill());
  return async (cell: string) => {
    out.length = 0;
    const result = await target.evaluate(target.transform(cell, {}));
    await target.flush();
    const error = result.exceptionDetails?.exception ? (await target.describeError(result.exceptionDetails.exception)).message : undefined;
    return { stdout: out.join(""), error };
  };
}

test("DENOC-020 process.argv and Deno.args carry no kernel arguments", { skip, timeout: 120_000 }, async (t) => {
  const run = await compatLauncher(t, mkdtempSync(join(tmpdir(), "cdpk-compat-")), null);
  const { stdout, error } = await run("console.log(JSON.stringify({ argv: process.argv, args: Deno.args }))");
  assert.equal(error, undefined);
  const seen = JSON.parse(stdout.trim());
  assert.equal(seen.argv.length, 2, stdout);
  assert.match(seen.argv[1], /bootstrap\.mjs$/);
  assert.deepEqual(seen.args, []);
  assert.ok(!stdout.includes(CDPK_CONFIG_ARG));
});

test("DENOC-001 cell alias import through the kernel", { skip, timeout: 120_000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "cdpk-compat-alias-"));
  writeFileSync(join(dir, "deno.json"), JSON.stringify({ imports: { helper: "./helper.ts" } }));
  writeFileSync(join(dir, "helper.ts"), 'export const greet = (name: string): string => "hi " + name;\n');
  const run = await compatLauncher(t, dir, join(dir, "deno.json"));
  const { stdout, error } = await run('import { greet } from "helper"; console.log(greet("there"))');
  assert.equal(error, undefined);
  assert.equal(stdout.trim(), "hi there");
});

test("DENOC-009 cell error names the member", { skip, timeout: 120_000 }, async (t) => {
  const run = await compatLauncher(t, mkdtempSync(join(tmpdir(), "cdpk-compat-")), null);
  const { error } = await run("Deno.serve()");
  assert.equal(error, "Deno.serve is not supported on the Bun kernel");
});

test("DENOC-020 outside compat there is no Deno global", { skip, timeout: 120_000 }, async (t) => {
  const { run, events } = await launch(t);
  await run("console.log(typeof Deno)");
  assert.ok(events.some((e) => "stream" in e && e.text.trim() === "undefined"));
});

test("DENOC-020 test hooks map https://fx.test to the fixture server", { skip, timeout: 120_000 }, async (t) => {
  const server = await startFixtureServer({ "/mod.ts": { body: 'export const hello: string = "from fx";\n', contentType: "application/typescript" } });
  t.after(() => server.close());
  const dir = mkdtempSync(join(tmpdir(), "cdpk-hooks-nb-"));
  withHostEnv(t, { CDPK_DENO_CACHE_DIR: join(dir, "cache") });
  writeFileSync(join(dir, ".deno-test-hooks.json"), JSON.stringify({ origin: server.origin }));
  const out: string[] = [];
  const target = await BunTarget.launch(
    { stream: (_s, text) => void out.push(text), message: () => {}, exit: () => {} },
    { cwd: dir, compat: { configPath: null, allowUntestedBun: true, testHooks: fileURLToPath(new URL("./deno-test-hooks.mjs", import.meta.url)) } },
  );
  t.after(() => target.kill());
  await target.evaluate(target.transform('import { hello } from "https://fx.test/mod.ts"; console.log(hello)', {}));
  await target.flush();
  assert.equal(out.join("").trim(), "from fx");
  assert.ok((server.requests.get("/mod.ts") ?? 0) >= 1);
});

const HOOKS_MODULE = fileURLToPath(new URL("./deno-test-hooks.mjs", import.meta.url));
const UNTRUSTED_DIR_MODE = 0o777;

/** Launches the Bun compat runtime in `dir` as the kernel would (denoProjectFor), against the fixture server. */
async function kernelLikeCompat(t: { after(fn: () => void): void }, dir: string) {
  const server = await startFixtureServer({ "/mod.ts": { body: 'export const hello: string = "from fx";\n', contentType: "application/typescript" } });
  t.after(() => server.close());
  withHostEnv(t, { CDPK_DENO_CACHE_DIR: join(dir, "cache") });
  writeFileSync(join(dir, ".deno-test-hooks.json"), JSON.stringify({ origin: server.origin }));
  const resolved = denoProjectFor("bun", true, dir);
  const out: string[] = [];
  const target = await BunTarget.launch(
    { stream: (_s, text) => void out.push(text), message: () => {}, exit: () => {} },
    {
      cwd: dir,
      compat: { configPath: resolved.project?.configPath ?? null, configError: resolved.configError, allowUntestedBun: true, testHooks: HOOKS_MODULE },
    },
  );
  t.after(() => target.kill());
  return async (cell: string) => {
    out.length = 0;
    const result = await target.evaluate(target.transform(cell, {}));
    await target.flush();
    const error = result.exceptionDetails?.exception ? (await target.describeError(result.exceptionDetails.exception)).message : undefined;
    return { stdout: out.join(""), error };
  };
}

test("DENOC-003 compat: an unparseable deno.json fails every remote import naming the config", { skip, timeout: 120_000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "cdpk-badcfg-"));
  writeFileSync(join(dir, "deno.json"), "<<<<<<< HEAD\n{}\n");
  writeFileSync(join(dir, "helper.ts"), 'export const local: string = "local ok";\n');
  const run = await kernelLikeCompat(t, dir);
  const remote = await run('import { hello } from "https://fx.test/mod.ts"; console.log(hello)');
  assert.ok(remote.error?.includes(`cannot use project config ${join(dir, "deno.json")}: `), String(remote.error));
  const local = await run('import { local } from "./helper.ts"; console.log(local)');
  assert.equal(local.error, undefined);
  assert.equal(local.stdout.trim(), "local ok");
});

test("DENOC-003 compat: a deno.json in an untrusted directory fails every remote import naming the config", { skip: skip || process.platform === "win32", timeout: 120_000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "cdpk-untrusted-"));
  writeFileSync(join(dir, "deno.json"), "{}\n");
  writeFileSync(join(dir, "helper.ts"), 'export const local: string = "local ok";\n');
  chmodSync(dir, UNTRUSTED_DIR_MODE);
  const run = await kernelLikeCompat(t, dir);
  const remote = await run('import { hello } from "https://fx.test/mod.ts"; console.log(hello)');
  assert.ok(remote.error?.includes(`cannot use project config ${join(dir, "deno.json")}: `), String(remote.error));
  const local = await run('import { local } from "./helper.ts"; console.log(local)');
  assert.equal(local.error, undefined);
  assert.equal(local.stdout.trim(), "local ok");
});
