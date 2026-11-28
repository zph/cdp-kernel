// BUNK-042: an interrupt during a checkpoint, real Bun, KernelCore + FakeChannels.
// The runtime's test-only checkpoint hook holds the checkpoint open: it writes
// SPIN (proving the runtime began the checkpoint) and spins while HOLD exists.
// Every step waits on marker files or host events, never on time.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BunTarget, type BunTestHooks } from "../src/bun-target.ts";
import { CheckpointStore } from "../src/checkpoints.ts";
import { INTERRUPT_ENAME, KernelCore } from "../src/kernel-core.ts";
import type { OutgoingMessage } from "../src/message.ts";
import { FakeChannels } from "./fake-channels.ts";
import { hasBun } from "./bun.ts";

const skip = !hasBun();
const MARKER_POLL_MS = 10;
const MARKER_DEADLINE_MS = 60_000;
/** The escalation never fires on its own in cases (a)-(c). */
const LARGE_GRACE_MS = 600_000;
/** Case (d): the escalation fires at once. */
const ZERO_GRACE_MS = 0;
/** The host has read ckptStart (not just the runtime written it) for the held checkpoint: pre and post of each earlier cell, then it. */
const CHECKPOINTS_BEFORE_SECOND_CELL_PRE = 3;
const CHECKPOINTS_BEFORE_SECOND_CELL_POST = 4;
const CHECKPOINTS_BEFORE_THIRD_CELL_PRE = 5;
/** Case (e): the ordinary interrupt's ping window. */
const PING_GRACE_MS = 100;

/** `hold`: which checkpoint the runtime holds open (the hook is spent once it has). */
async function harness(
  t: { after(fn: () => void): void },
  graceMs: number,
  hold?: { phase: "pre" | "post"; count: number },
  withStore = true,
  extraHooks: BunTestHooks = {},
) {
  const dir = mkdtempSync(join(tmpdir(), "cdpk-ckptint-"));
  const channels = new FakeChannels();
  const store = new CheckpointStore();
  const events: string[] = [];
  const waiters: { event: string; count: number; resolve: () => void }[] = [];
  const holdPath = join(dir, "HOLD");
  if (hold !== undefined) writeFileSync(holdPath, "1");
  // One object for every launch: the hook is spent for later runtimes too.
  const testHooks: BunTestHooks = {
    ...extraHooks,
    ...(hold === undefined ? {} : { runtimeCheckpoint: { ...hold, hold: holdPath, spin: join(dir, "SPIN") } }),
    trace: (event) => {
      events.push(event);
      for (const w of waiters) if (w.event === event && events.filter((e) => e === event).length >= w.count) w.resolve();
    },
  };
  const core = new KernelCore({
    runtime: "bun",
    version: "0",
    channels,
    launchTarget: (target) => BunTarget.launch(target, { checkpoints: withStore ? store : undefined, interruptGraceMs: graceMs, testHooks }),
    log: () => {},
    exit: () => {},
  });
  void core.run();
  t.after(() => {
    channels.push("control", "shutdown_request", { restart: false });
    rmSync(dir, { recursive: true, force: true });
  });
  const start = (code: string) => {
    const id = channels.push("shell", "execute_request", { code });
    // Asked for late: FakeChannels.replyOf keeps one waiter, so a concurrent wait on another reply would replace it.
    return { id, done: () => channels.replyOf("execute_reply", id) };
  };
  const run = async (code: string) => {
    const cell = start(code);
    return { id: cell.id, reply: await cell.done() };
  };
  /** Resolves once `count` runtime-exit notes were published. */
  const waitExitNotes = async (count: number) => {
    const deadline = Date.now() + MARKER_DEADLINE_MS;
    while (exitNotes().length < count) {
      assert.ok(Date.now() < deadline, "no exit note");
      await new Promise((r) => setTimeout(r, MARKER_POLL_MS));
    }
  };
  const waitFile = async (name: string) => {
    const deadline = Date.now() + MARKER_DEADLINE_MS;
    while (!existsSync(join(dir, name))) {
      assert.ok(Date.now() < deadline, `marker ${name} never appeared`);
      await new Promise((r) => setTimeout(r, MARKER_POLL_MS));
    }
  };
  /** Resolves once the host has sent its `count`-th `event`. */
  const waitTrace = (event: string, count: number) =>
    new Promise<void>((resolve) => {
      waiters.push({ event, count, resolve });
      if (events.filter((e) => e === event).length >= count) resolve();
    });
  const interrupt = async () => {
    const id = channels.push("control", "interrupt_request");
    await channels.replyOf("interrupt_reply", id);
  };
  const stdout = (id: string) =>
    channels.published
      .filter((m) => m.header.msg_type === "stream" && m.content.name === "stdout" && m.parentHeader.msg_id === id)
      .map((m) => String(m.content.text))
      .join("");
  const pidOf = (id: string) => Number(/pid=(\d+)/.exec(stdout(id))?.[1]);
  const streamsWith = (key: string): OutgoingMessage[] =>
    channels.published.filter((m) => m.header.msg_type === "stream" && (m.metadata.cdp_kernel as Record<string, unknown> | undefined)?.[key] === true);
  /** The immediate exit note of a runtime that was stopped (BUNK-021), and the restore notices (state_reset). */
  const exitNotes = () => streamsWith("runtime_exited");
  const stateResets = () => streamsWith("state_reset");
  const gate = (name: string) => JSON.stringify(join(dir, name));
  const printPid = 'console.log("pid=" + process.pid)';
  return { channels, store, dir, start, run, waitFile, waitExitNotes, events, waitTrace, interrupt, pidOf, exitNotes, stateResets, stdout, gate, printPid };
}

const EXIT_NOTE_METADATA = { cdp_kernel: { runtime_exited: true, reason: "interrupt", runtime: "bun" } };

test("BUNK-042 (a) pre, one interrupt: not run, Interrupted, same runtime, not a failed cell", { skip }, async (t) => {
  const h = await harness(t, LARGE_GRACE_MS, { phase: "pre", count: 3 });
  const setup = await h.run(h.printPid);
  const pid = h.pidOf(setup.id);
  assert.equal((await h.run('throw new Error("boom")')).reply.content.status, "error");
  const interrupted = h.start(`(await import("node:fs")).writeFileSync(${h.gate("RAN")}, "1")`);
  await h.waitFile("SPIN");
  await h.waitTrace("checkpoint-started", CHECKPOINTS_BEFORE_THIRD_CELL_PRE);
  await h.interrupt();
  rmSync(join(h.dir, "HOLD"));
  const reply = await interrupted.done();
  assert.equal(reply.content.status, "error");
  assert.equal(reply.content.ename, INTERRUPT_ENAME);
  assert.ok(!existsSync(join(h.dir, "RAN")), "the interrupted cell ran");
  assert.equal(h.exitNotes().length, 0, "the runtime was restarted");
  // Its pre-cell checkpoint is a valid snapshot, but the cell is not a failed one: rollback targets cell 2.
  assert.ok(h.store.pre(3));
  assert.equal(h.store.statusOf(3), undefined);
  assert.equal(h.store.latestFailedPre()?.count, 2);
  assert.equal(h.pidOf((await h.run(h.printPid)).id), pid);
});

test("BUNK-042 (b) post, one interrupt: status kept, post not taken, same runtime", { skip }, async (t) => {
  const h = await harness(t, LARGE_GRACE_MS, { phase: "post", count: 2 });
  const pid = h.pidOf((await h.run(h.printPid)).id);
  const cell = h.start("1");
  await h.waitFile("SPIN");
  await h.waitTrace("checkpoint-started", CHECKPOINTS_BEFORE_SECOND_CELL_POST);
  await h.interrupt();
  rmSync(join(h.dir, "HOLD"));
  assert.equal((await cell.done()).content.status, "ok");
  assert.equal(h.exitNotes().length, 0);
  assert.equal(h.pidOf((await h.run(h.printPid)).id), pid);
  assert.equal(h.store.statusOf(2), "ok");
  assert.ok(h.store.pre(2));
  assert.equal(h.store.post(2), undefined);
});

/** Cases (c) and (d), post phase: HOLD is never removed, so only the escalation can end the checkpoint. */
async function escalates(t: { after(fn: () => void): void }, graceMs: number, interrupts: number) {
  const h = await harness(t, graceMs, { phase: "post", count: 2 });
  const pid = h.pidOf((await h.run(h.printPid)).id);
  const cell = h.start("1");
  await h.waitFile("SPIN");
  await h.waitTrace("checkpoint-started", CHECKPOINTS_BEFORE_SECOND_CELL_POST);
  for (let i = 0; i < interrupts; i++) await h.interrupt();
  // The cell's status stands even though its post-cell checkpoint was cut short (BUNK-043).
  assert.equal((await cell.done()).content.status, "ok");
  const [note] = h.exitNotes();
  assert.ok(note, "no exit note");
  assert.deepEqual(note.metadata, EXIT_NOTE_METADATA);
  assert.equal(h.stateResets().length, 0, "the restore notice waits for the next cell");
  rmSync(join(h.dir, "HOLD"));
  const next = await h.run(h.printPid);
  assert.notEqual(h.pidOf(next.id), pid);
  assert.equal(h.stateResets().length, 1);
}

/** Cases (c) and (d), pre phase: the cell is not run, replies Interrupted, and the runtime is stopped. */
async function escalatesPre(t: { after(fn: () => void): void }, graceMs: number, interrupts: number) {
  const h = await harness(t, graceMs, { phase: "pre", count: 2 });
  const pid = h.pidOf((await h.run(h.printPid)).id);
  const cell = h.start(`(await import("node:fs")).writeFileSync(${h.gate("RAN")}, "1")`);
  await h.waitFile("SPIN");
  await h.waitTrace("checkpoint-started", CHECKPOINTS_BEFORE_SECOND_CELL_PRE);
  for (let i = 0; i < interrupts; i++) await h.interrupt();
  const reply = await cell.done();
  assert.equal(reply.content.ename, INTERRUPT_ENAME);
  assert.ok(!existsSync(join(h.dir, "RAN")), "the interrupted cell ran");
  const [note] = h.exitNotes();
  assert.ok(note, "no exit note");
  assert.deepEqual(note.metadata, EXIT_NOTE_METADATA);
  assert.equal(h.stateResets().length, 0, "the restore notice waits for the next cell");
  rmSync(join(h.dir, "HOLD"));
  const next = await h.run(h.printPid);
  assert.notEqual(h.pidOf(next.id), pid, "the stuck runtime was not replaced");
  assert.equal(h.stateResets().length, 1);
}

test("BUNK-042 (c) second interrupt escalates to the busy-runtime stop", { skip }, async (t) => {
  await escalates(t, LARGE_GRACE_MS, 2);
});

test("BUNK-042 (d) the grace period escalates", { skip }, async (t) => {
  await escalates(t, ZERO_GRACE_MS, 1);
});

test("BUNK-042 (c) pre phase: second interrupt during the pre-cell checkpoint escalates to the busy-runtime stop", { skip }, async (t) => {
  await escalatesPre(t, LARGE_GRACE_MS, 2);
});

test("BUNK-042 (d) pre phase: the grace period expiring during the pre-cell checkpoint escalates", { skip }, async (t) => {
  await escalatesPre(t, ZERO_GRACE_MS, 1);
});

test("BUNK-020 BUNK-043: a cell that finished ok without a post-cell checkpoint is reverted by an idle death, and the notice says so", { skip }, async (t) => {
  const h = await harness(t, LARGE_GRACE_MS, { phase: "post", count: 2 });
  const setup = await h.run(`let q = 1; ${h.printPid}`);
  const pid = h.pidOf(setup.id);
  const cell = h.start("q = 2");
  await h.waitFile("SPIN");
  await h.waitTrace("checkpoint-started", CHECKPOINTS_BEFORE_SECOND_CELL_POST);
  await h.interrupt();
  rmSync(join(h.dir, "HOLD"));
  assert.equal((await cell.done()).content.status, "ok");
  assert.equal(h.store.post(2), undefined);
  assert.equal(h.exitNotes().length, 0, "the runtime was stopped by the interrupt");
  // The runtime is alive and idle; q is 2 in it. Kill it, wait until the host has seen it die.
  process.kill(pid, "SIGKILL");
  await h.waitExitNotes(1);
  const next = await h.run('console.log("q=" + q)');
  assert.equal(h.stdout(next.id).trim(), "q=1", "cell 2's effect survived: restored from after it");
  const [reset] = h.stateResets();
  assert.ok(reset, "no restore notice");
  assert.deepEqual((reset.metadata.cdp_kernel as { from: unknown }).from, { count: 2, phase: "pre", cellStatus: "ok" });
  const text = String(reset.content.text);
  assert.ok(text.includes("post-cell checkpoint was not complete") && text.includes("before cell [2]"), text);
});

test("BUNK-008: with no checkpoint store the target sends no checkpoint op, runs cells, and rollback is refused as off", { skip }, async (t) => {
  const h = await harness(t, LARGE_GRACE_MS, undefined, false);
  assert.equal((await h.run("let a = 1")).reply.content.status, "ok");
  assert.equal((await h.run('throw new Error("boom")')).reply.content.status, "error");
  const rollback = await h.run("await jupyter.rollback()");
  assert.equal(rollback.reply.content.status, "error");
  assert.match(String(rollback.reply.content.evalue), /checkpoints are off/);
  assert.ok(h.events.includes("eval-sent"), "the cells did not reach the runtime");
  assert.deepEqual(h.events.filter((e) => e === "checkpoint-sent" || e === "checkpoint-stored"), []);
  assert.equal(h.store.list().length, 0);
});

test("BUNK-042 (e) an interrupt before ckptStart is ordinary: busy runtime stopped, next cell answers", { skip }, async (t) => {
  const h = await harness(t, PING_GRACE_MS);
  const gate = h.gate;
  const setup = await h.run(`
const fs = await import("node:fs");
console.log("pid=" + process.pid);
const poll = setInterval(() => {
  if (!fs.existsSync(${gate("GO")})) return;
  clearInterval(poll);
  fs.writeFileSync(${gate("BUSY")}, "1");
  while (!fs.existsSync(${gate("STOP")})) {}
}, 5);
`);
  const pid = h.pidOf(setup.id);
  // The timer starts spinning only now, after the first cell's checkpoints are done.
  writeFileSync(join(h.dir, "GO"), "1");
  await h.waitFile("BUSY");
  const checkpointsSent = 2; // pre and post of the first cell
  const next = h.start(`fs.writeFileSync(${gate("RAN")}, "1")`);
  await h.waitTrace("checkpoint-sent", checkpointsSent + 1);
  await h.interrupt();
  const reply = await next.done();
  assert.equal(reply.content.ename, INTERRUPT_ENAME);
  assert.ok(!existsSync(join(h.dir, "RAN")));
  const [note] = h.exitNotes();
  assert.deepEqual(note.metadata, EXIT_NOTE_METADATA);
  const after = await h.run(h.printPid);
  assert.notEqual(h.pidOf(after.id), pid);
  assert.equal(h.stateResets().length, 1);
});

/** The ping window of case (f): long enough that releasing the checkpoint after the timeout beats the escalation. */
const RECHECK_GRACE_MS = 1_000;

test("BUNK-042 (f) ckptStart read after the interrupt began, before its ping timed out: the first interrupt does not kill", { skip }, async (t) => {
  let releaseCkptStart: () => void = () => {};
  const deferCkptStart = new Promise<void>((resolve) => (releaseCkptStart = resolve));
  const h = await harness(t, RECHECK_GRACE_MS, { phase: "pre", count: 1 }, true, { deferCkptStart });
  const interrupted = h.start(`(await import("node:fs")).writeFileSync(${h.gate("RAN")}, "1")`);
  await h.waitFile("SPIN");
  void h.waitTrace("interrupt-begun", 1).then(releaseCkptStart);
  const interruptDone = h.interrupt();
  await h.waitTrace("ping-timed-out", 1);
  rmSync(join(h.dir, "HOLD"));
  await interruptDone;
  const reply = await interrupted.done();
  assert.equal(reply.content.status, "error");
  assert.equal(reply.content.ename, INTERRUPT_ENAME);
  assert.ok(!existsSync(join(h.dir, "RAN")), "the interrupted cell ran");
  assert.equal(h.exitNotes().length, 0, "the runtime was killed by the first interrupt");
});
