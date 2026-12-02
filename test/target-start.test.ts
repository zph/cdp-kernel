// A target that fails or stalls while starting is stopped, so it can't keep
// the host (or a test file) running (#52).
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Target, type TargetEvents } from "../src/target.ts";
import { BunTarget } from "../src/bun-target.ts";
import { type WorkerHost, WorkerdTarget } from "../src/workerd-target.ts";

const events: TargetEvents = { stream: () => {}, message: () => {}, exit: () => {} };

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

const KILL_POLL_ATTEMPTS = 40;
const KILL_POLL_INTERVAL_MS = 25;

// Long enough that a loaded machine still runs the fake before the start gives up.
const FAKE_START_TIMEOUT_MS = 3_000;
const MARKER = "started";
const PID_FILE = "pid";

// A fake runtime first leaves a marker, then publishes its pid atomically.
function fakePreamble(dir: string): string {
  const pid = join(dir, PID_FILE);
  return `: > "${join(dir, MARKER)}"\necho $$ > "${pid}.tmp" && mv "${pid}.tmp" "${pid}"`;
}

function processesMentioning(needle: string): string[] {
  const ps = spawnSync("ps", ["-A", "-o", "pid=,ppid=,command="], { encoding: "utf8" });
  assert.equal(ps.status, 0, ps.stderr);
  return ps.stdout.split("\n").filter((line) => line.includes(needle));
}

// The fake must have run, and nothing running it may be left: not the
// recorded pid, and not a process whose command still names the fake's
// directory (the shell, before it exec'd).
async function assertRuntimeKilled(dir: string): Promise<void> {
  assert.ok(existsSync(join(dir, MARKER)), "the fake runtime never started");
  const pidFile = join(dir, PID_FILE);
  // No pid file: killed between the marker and the pid, which is still stopped.
  const pid = existsSync(pidFile) ? Number(readFileSync(pidFile, "utf8")) : 0;
  if (existsSync(pidFile)) assert.ok(pid > 0, `pid file held ${pid}`);
  for (let i = 0; i < KILL_POLL_ATTEMPTS && ((pid > 0 && alive(pid)) || processesMentioning(dir).length > 0); i++) {
    await new Promise((r) => setTimeout(r, KILL_POLL_INTERVAL_MS));
  }
  assert.equal(pid > 0 && alive(pid), false, "the stalled runtime was killed");
  assert.deepEqual(processesMentioning(dir), [], "no process of the fake runtime is left");
}

test("a target whose inspector never comes up is stopped when the start times out", { skip: process.platform === "win32" }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "cdpk-start-"));
  const fake = join(dir, "fake-node");
  // Stands in for a runtime that hangs before printing its inspector URL.
  writeFileSync(fake, `#!/bin/sh\n${fakePreamble(dir)}\nexec sleep 60\n`);
  chmodSync(fake, 0o755);

  await assert.rejects(
    Target.launch("node", events, { executable: fake, startTimeoutMs: FAKE_START_TIMEOUT_MS }),
    /did not start within 3s/,
  );
  await assertRuntimeKilled(dir);
});

test("a target whose bootstrap never installs the shim is stopped when the start times out", { skip: process.platform === "win32" }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "cdpk-start-"));
  const fake = join(dir, "fake-node");
  // A real inspector, but a script that never defines __cdpk: the probe loop
  // used to give up after 5 s and return a target every cell fails on (#134).
  writeFileSync(
    fake,
    `#!/bin/sh\n${fakePreamble(dir)}\nexec "${process.execPath}" --inspect=127.0.0.1:0 --inspect-publish-uid=stderr -e "setInterval(() => {}, 1000)"\n`,
  );
  chmodSync(fake, 0o755);

  await assert.rejects(
    Target.launch("node", events, { executable: fake, startTimeoutMs: 6_000 }),
    /did not start within 6s/,
  );
  await assertRuntimeKilled(dir);
});

test("a bun target that never becomes ready is stopped when the start times out", { skip: process.platform === "win32" }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "cdpk-start-"));
  const fake = join(dir, "fake-bun");
  // Stays up but never says it's ready on its channel (#336).
  writeFileSync(fake, `#!/bin/sh\n${fakePreamble(dir)}\nexec sleep 60\n`);
  chmodSync(fake, 0o755);

  await assert.rejects(BunTarget.launch(events, { executable: fake, startTimeoutMs: FAKE_START_TIMEOUT_MS }), /did not start within 3s/);
  await assertRuntimeKilled(dir);
});

test("a workerd driver that never answers is stopped when the start times out", async () => {
  let stopped = false;
  // A session that is open but never replies (#336).
  const host: WorkerHost = {
    runtime: "workerd test",
    channel: { send: () => {}, onMessage: () => {}, onClose: () => {}, close: () => {} },
    stop: () => void (stopped = true),
    onExit: () => {},
  };
  await assert.rejects(
    WorkerdTarget.open(host, tmpdir(), events, "workerd", { startTimeoutMs: 200 }),
    /the workerd driver did not start within 0.2s/,
  );
  assert.equal(stopped, true, "the host was stopped");
});
