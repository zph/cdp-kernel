// Checkpoints on the Bun target, end to end through KernelCore with a real
// Bun: the order of host writes (BUNK-001, BUNK-004), the failure notice
// (BUNK-011) and restore after the runtime dies (BUNK-019..021, 041, 043).
// Every wait is on a marker file or a host event, never on time.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BunTarget, type BunTestHooks, NO_FAILED_CELL_MESSAGE } from "../src/bun-target.ts";
import { CHECKPOINT_KEEP, CheckpointStore } from "../src/checkpoints.ts";
import { KernelCore } from "../src/kernel-core.ts";
import type { OutgoingMessage } from "../src/message.ts";
import { FakeChannels } from "./fake-channels.ts";
import { hasBun } from "./bun.ts";

const skip = !hasBun();
const MARKER_POLL_MS = 10;
/** A marker that never appears fails the test instead of hanging it. */
const MARKER_DEADLINE_MS = 60_000;
/** The escalation delay is never what these tests wait on, except where the runtime must be stopped. */
const LARGE_GRACE_MS = 600_000;
const BUSY_GRACE_MS = 100;
/** Pre and post of cell 1, pre of cell 2, then the held post of cell 2. */
const CHECKPOINTS_BEFORE_SECOND_CELL_POST = 4;
/** A liveness bound for a restore that never replies; the test asserts only that it ends. */
const SHORT_RESTORE_TIMEOUT_MS = 200;

interface HarnessOptions {
  hooks?: BunTestHooks;
  graceMs?: number;
  restoreTimeoutMs?: number;
}

async function harness(t: { after(fn: () => void): void }, options: HarnessOptions = {}) {
  const dir = mkdtempSync(join(tmpdir(), "cdpk-ckpt-"));
  const channels = new FakeChannels();
  const store = new CheckpointStore();
  const trace: string[] = [];
  const waiters: { event: string; count: number; resolve: () => void }[] = [];
  // One object for every launch: one-shot hooks are spent for later runtimes too.
  const testHooks: BunTestHooks = { ...options.hooks, trace: (e) => {
      trace.push(e);
      for (const w of waiters) if (w.event === e && trace.filter((x) => x === e).length >= w.count) w.resolve();
    },
  };
  const core = new KernelCore({
    runtime: "bun",
    version: "0",
    channels,
    launchTarget: (events) =>
      BunTarget.launch(events, {
        checkpoints: store,
        interruptGraceMs: options.graceMs ?? LARGE_GRACE_MS,
        restoreTimeoutMs: options.restoreTimeoutMs,
        testHooks,
      }),
    log: () => {},
    exit: () => {},
  });
  void core.run();
  t.after(() => {
    channels.push("control", "shutdown_request", { restart: false });
    rmSync(dir, { recursive: true, force: true });
  });
  const start = (code: string, silent = false) => {
    const id = channels.push("shell", "execute_request", { code, silent });
    // Asked for late: FakeChannels.replyOf keeps one waiter, so a concurrent wait on another reply would replace it.
    return { id, done: () => channels.replyOf("execute_reply", id) };
  };
  const run = async (code: string, silent = false) => {
    const cell = start(code, silent);
    return { id: cell.id, reply: await cell.done() };
  };
  const stderr = (id: string): OutgoingMessage[] =>
    channels.published.filter((m) => m.header.msg_type === "stream" && m.content.name === "stderr" && m.parentHeader.msg_id === id);
  const stdout = (id: string) =>
    channels.published
      .filter((m) => m.header.msg_type === "stream" && m.content.name === "stdout" && m.parentHeader.msg_id === id)
      .map((m) => String(m.content.text))
      .join("");
  const waitFile = async (name: string) => {
    const deadline = Date.now() + MARKER_DEADLINE_MS;
    while (!existsSync(join(dir, name))) {
      assert.ok(Date.now() < deadline, `marker ${name} never appeared`);
      await new Promise((r) => setTimeout(r, MARKER_POLL_MS));
    }
  };
  /** Code that creates the marker file `name` in the test's directory. */
  const mark = (name: string) => `(await import("node:fs")).writeFileSync(${JSON.stringify(join(dir, name))}, "1")`;
  const meta = (m: OutgoingMessage) => m.metadata.cdp_kernel as Record<string, unknown> | undefined;
  const stateResets = () => channels.published.filter((m) => m.header.msg_type === "stream" && meta(m)?.state_reset === true);
  const exitNotes = () => channels.published.filter((m) => m.header.msg_type === "stream" && meta(m)?.runtime_exited === true);
  const interrupt = async () => {
    const id = channels.push("control", "interrupt_request");
    await channels.replyOf("interrupt_reply", id);
  };
  /** Resolves once the host has seen its `count`-th `event`. */
  const waitTrace = (event: string, count: number) =>
    new Promise<void>((resolve) => {
      waiters.push({ event, count, resolve });
      if (trace.filter((e) => e === event).length >= count) resolve();
    });
  return { testHooks, waitTrace, channels, store, trace, dir, start, run, stderr, stdout, waitFile, mark, stateResets, exitNotes, interrupt, meta };
}

test("BUNK-001 BUNK-004: checkpoint reply precedes eval request", { skip }, async (t) => {
  const { run, trace } = await harness(t);
  const { reply } = await run("const a = 1");
  assert.equal(reply.content.status, "ok");
  const sent = trace.indexOf("checkpoint-sent");
  const stored = trace.indexOf("checkpoint-stored");
  const evalSent = trace.indexOf("eval-sent");
  assert.ok(sent >= 0 && sent < stored && stored < evalSent, trace.join(","));
});

test("BUNK-011: notice lists what a failed cell added and changed", { skip }, async (t) => {
  const { run, stderr } = await harness(t);
  await run("let a = 1");
  const { id, reply } = await run('a = 2; const tmp = 3; throw new Error("boom")');
  assert.equal(reply.content.status, "error");
  const notice = stderr(id).find((m) => String(m.content.text).includes("failed."));
  assert.ok(notice, "no failure notice");
  assert.match(String(notice.content.text), /Added: tmp\. Changed since before it ran: a\.\n/);
  assert.match(String(notice.content.text), /`await jupyter\.rollback\(\)`/);
  const meta = (notice.metadata.cdp_kernel as { checkpoint: Record<string, unknown> }).checkpoint;
  assert.deepEqual([meta.added, meta.changed, meta.removed], [["tmp"], ["a"], []]);
});

test("BUNK-011: fallback notice when pre is missing", { skip }, async (t) => {
  const { run, stderr } = await harness(t, { hooks: { checkpointFails: "pre" } });
  const { id, reply } = await run('throw new Error("boom")');
  assert.equal(reply.content.status, "error");
  const texts = stderr(id).map((m) => String(m.content.text));
  assert.ok(texts.some((x) => x.includes("no checkpoint before cell [1]")), texts.join("|"));
  const notice = stderr(id).find((m) => String(m.content.text).includes("there is no checkpoint from before it"));
  assert.ok(notice, texts.join("|"));
  assert.deepEqual(notice.metadata, { cdp_kernel: { checkpoint: { count: 1, available: false } } });
});

test("BUNK-011: fallback notice when post not taken", { skip }, async (t) => {
  // The runtime holds the failing cell's post-cell checkpoint open while HOLD exists (BUNK-042).
  const dir = mkdtempSync(join(tmpdir(), "cdpk-hold-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const hold = join(dir, "HOLD");
  const spin = join(dir, "SPIN");
  writeFileSync(hold, "1");
  const h = await harness(t, { hooks: { runtimeCheckpoint: { phase: "post", count: 2, hold, spin } } });
  await h.run("1");
  const started = h.waitTrace("checkpoint-started", CHECKPOINTS_BEFORE_SECOND_CELL_POST);
  const failing = h.start('throw new Error("boom")');
  const deadline = Date.now() + MARKER_DEADLINE_MS;
  while (!existsSync(spin)) {
    assert.ok(Date.now() < deadline, "the runtime never began the checkpoint");
    await new Promise((r) => setTimeout(r, MARKER_POLL_MS));
  }
  await started;
  await h.interrupt();
  rmSync(hold);
  const reply = await failing.done();
  assert.equal(reply.content.status, "error");
  assert.equal(reply.content.ename, "Error");
  const notice = h.stderr(failing.id).find((m) => String(m.content.text).includes("could not be compared"));
  assert.ok(notice, h.stderr(failing.id).map((m) => m.content.text).join("|"));
  assert.deepEqual(notice.metadata, { cdp_kernel: { checkpoint: { count: 2, compared: false, rollback: "await jupyter.rollback()" } } });
});

test("BUNK-019 BUNK-021: death mid-cell restores the pre-cell copies and one notice precedes the next cell's code", { skip }, async (t) => {
  const h = await harness(t);
  const first = await h.run("const keep = { n: 1 }; const fn = () => 1; let x = 5");
  const died = await h.run("keep.n = 2; x = 6; process.exit(9)");
  assert.equal(died.reply.content.ename, "RuntimeExited");
  assert.equal(h.stateResets().length, 0, "the exit note announces no reset");
  assert.equal(h.exitNotes().length, 1);
  const next = await h.run('console.log("CODE-RAN " + JSON.stringify([keep.n, x, typeof fn]))');
  assert.equal(next.reply.content.status, "ok");
  assert.match(h.stdout(next.id), /CODE-RAN \[1,5,"undefined"\]/);
  const resets = h.stateResets();
  assert.equal(resets.length, 1);
  const [notice] = resets;
  assert.equal(notice.parentHeader.msg_id, next.id);
  assert.match(String(notice.content.text), /^\[cdp-kernel\] bun stopped \(exit\); restored 2 bindings from before cell \[2\]: keep, x\nLost \(re-run the cell that made them\): fn \(cell \[1\]\)\n$/);
  const meta = h.meta(notice)!;
  assert.deepEqual(meta.restored, ["keep", "x"]);
  assert.deepEqual(meta.lost, [{ name: "fn", cell: 1 }]);
  assert.deepEqual(meta.from, { count: 2, phase: "pre", cellStatus: "died" });
  assert.equal(first.reply.content.status, "ok");
  const order = h.channels.published;
  const codeAt = order.findIndex((m) => String(m.content.text ?? "").includes("CODE-RAN"));
  assert.ok(order.indexOf(notice) < codeAt, "the notice must precede the cell's output");
  assert.equal(h.stateResets().length, 1);
  await h.run("1");
  assert.equal(h.stateResets().length, 1, "exactly one notice per death");
});

test("BUNK-021: a silent request leaves the notice for the next non-silent cell", { skip }, async (t) => {
  const h = await harness(t);
  await h.run("let kept = 1");
  await h.run("process.exit(9)");
  const silent = await h.run("kept", true);
  assert.equal(silent.reply.content.status, "ok");
  assert.equal(h.stateResets().length, 0);
  const next = await h.run("kept");
  assert.equal(next.reply.content.status, "ok");
  const [notice] = h.stateResets();
  assert.equal(notice.parentHeader.msg_id, next.id);
});

test("BUNK-041: restore kills the runtime -> one clean relaunch, all names lost, not retried; no second exit note or comm_close; original reason kept", { skip }, async (t) => {
  const h = await harness(t, { hooks: { restore: "exit" }, graceMs: BUSY_GRACE_MS });
  await h.run("let a = 1; const b = { x: 1 }");
  // A busy cell stopped by an interrupt: the original reason is "interrupt", not the failed restore's "exit".
  const busy = h.start(`${h.mark("BUSY")}; while (true) {}`);
  await h.waitFile("BUSY");
  await h.interrupt();
  assert.equal((await busy.done()).content.ename, "Interrupted");
  const next = await h.run('console.log("typeof a: " + typeof a)');
  assert.equal(next.reply.content.status, "ok");
  assert.match(h.stdout(next.id), /typeof a: undefined/);
  assert.equal(h.exitNotes().length, 1, "the failed restore added an exit note");
  assert.equal(h.channels.published.filter((m) => m.header.msg_type === "comm_close").length, 0);
  const [notice] = h.stateResets();
  assert.equal(h.stateResets().length, 1);
  const meta = h.meta(notice)!;
  assert.equal(meta.reason, "interrupt");
  assert.deepEqual(meta.restored, []);
  assert.deepEqual(meta.lost, [{ name: "a", cell: 1 }, { name: "b", cell: 1 }]);
  assert.match(String(meta.failure), /restore failed/);
  assert.match(String(notice.content.text), /restore failed/);
  assert.match(String(notice.content.text), /Lost \(re-run the cell that made them\): a \(cell \[1\]\), b \(cell \[1\]\)/);
  assert.match(h.store.pre(2)?.unrestorable ?? "", /restore failed/);
  // Not retried: the next death restores from the clean runtime's own checkpoint, not the unrestorable one.
  await h.run("let c = 3");
  await h.run("process.exit(9)");
  const after = await h.run('console.log("c=" + c)');
  assert.match(h.stdout(after.id), /c=3/);
  assert.equal(h.stateResets().length, 2);
});

test("BUNK-041: restore that never replies times out", { skip }, async (t) => {
  const h = await harness(t, { hooks: { restore: "hang" }, restoreTimeoutMs: SHORT_RESTORE_TIMEOUT_MS });
  await h.run("let a = 1");
  await h.run("process.exit(9)");
  const next = await h.run('console.log("typeof a: " + typeof a)');
  assert.equal(next.reply.content.status, "ok");
  assert.match(h.stdout(next.id), /typeof a: undefined/);
  const [notice] = h.stateResets();
  assert.match(String(h.meta(notice)!.failure), /did not reply within/);
  assert.deepEqual(h.meta(notice)!.lost, [{ name: "a", cell: 1 }]);
  assert.equal(h.exitNotes().length, 1);
});

test("BUNK-043: death during an ok cell's post checkpoint replies ok and the notice says the state is from before the cell", { skip }, async (t) => {
  const h = await harness(t, { hooks: { runtimeCheckpoint: { phase: "post", count: 2, exit: true } } });
  await h.run("let a = 1");
  const cell = await h.run("a = 2");
  assert.equal(cell.reply.content.status, "ok");
  assert.equal(h.exitNotes().length, 1);
  const next = await h.run('console.log("a=" + a)');
  assert.match(h.stdout(next.id), /a=1/);
  const [notice] = h.stateResets();
  assert.deepEqual(h.meta(notice)!.from, { count: 2, phase: "pre", cellStatus: "ok" });
  assert.match(String(notice.content.text), /Cell \[2\] completed, but its post-cell checkpoint was not complete, so the state is from before cell \[2\]\./);
});

const ROLLBACK_PROBE = 'try { await jupyter.rollback(); console.log("ROLLED") } catch (e) { console.log("MSG:" + e.message) }';

test("BUNK-012 BUNK-015: the most recent failed cell has no kept checkpoint but an older one does -> refuses naming both, not 'no failed cell'", { skip }, async (t) => {
  const h = await harness(t);
  await h.run("let a = 1");
  await h.run('throw new Error("first")'); // cell 2: failed, pre kept
  h.testHooks.checkpointFails = "pre";
  await h.run('throw new Error("second")'); // cell 3: failed, no pre-cell checkpoint
  h.testHooks.checkpointFails = undefined;
  assert.equal(h.store.pre(3), undefined);
  const probe = await h.run(ROLLBACK_PROBE);
  const out = h.stdout(probe.id);
  assert.doesNotMatch(out, new RegExp(NO_FAILED_CELL_MESSAGE));
  assert.match(out, /most recent failed cell \[3\] has no kept checkpoint/);
  assert.match(out, /\[2\]/);
  assert.match(out, /rollback\(\{ to: n \}\)/);
});

test("BUNK-015: no failed cell at all -> the no-failed-cell message", { skip }, async (t) => {
  const h = await harness(t);
  await h.run("let a = 1");
  const probe = await h.run(ROLLBACK_PROBE);
  assert.ok(h.stdout(probe.id).includes(NO_FAILED_CELL_MESSAGE));
});

test("BUNK-041 BUNK-019: restored runtime dies in its first cell -> that death follows BUNK-019, the checkpoint stays restorable", { skip }, async (t) => {
  const h = await harness(t);
  await h.run("let a = 1");
  await h.run("process.exit(9)"); // cell 2 kills runtime 1
  await h.run("process.exit(9)"); // cell 3: restore succeeds, then it kills the restored runtime while the cell runs
  const next = await h.run('console.log("a=" + a)');
  assert.match(h.stdout(next.id), /a=1/);
  const [, second] = h.stateResets();
  assert.ok(second !== undefined, "no second state reset");
  assert.equal(h.meta(second)!.failure, undefined);
  const probe = await h.run("await jupyter.rollback({ to: 2 }); 1");
  assert.equal(probe.reply.content.status, "ok");
});

test("BUNK-041: restored runtime dies during its first pre-cell checkpoint -> counts as a failed restore", { skip }, async (t) => {
  const h = await harness(t);
  await h.run("let a = 1");
  await h.run("process.exit(9)");
  h.testHooks.runtimeCheckpoint = { phase: "pre", exit: true };
  await h.run("let b = 2");
  const next = await h.run('console.log("typeof a: " + typeof a)');
  assert.match(h.stdout(next.id), /typeof a: undefined/);
  const resets = h.stateResets();
  assert.match(String(h.meta(resets[resets.length - 1]!)!.failure), /died after restoring/);
});

test("BUNK-041: restored runtime completes a cell and then dies -> restores normally", { skip }, async (t) => {
  const h = await harness(t);
  await h.run("let a = 1");
  await h.run("process.exit(9)");
  await h.run("let b = 2"); // completes on the restored runtime
  await h.run("process.exit(9)");
  const next = await h.run('console.log("a=" + a + " b=" + b)');
  assert.match(h.stdout(next.id), /a=1 b=2/);
  const resets = h.stateResets();
  assert.equal(resets.length, 2);
  assert.equal(h.meta(resets[1]!)!.failure, undefined);
});

test("BUNK-041: restored runtime dies while idle before any cell completed -> failed restore", { skip }, async (t) => {
  const h = await harness(t);
  await h.run("let a = 1");
  await h.run("process.exit(9)");
  await h.run("setTimeout(() => process.exit(9), 0)", true);
  const deadline = Date.now() + MARKER_DEADLINE_MS;
  while (h.exitNotes().length < 2) {
    assert.ok(Date.now() < deadline, "the idle death never arrived");
    await new Promise((r) => setTimeout(r, MARKER_POLL_MS));
  }
  const next = await h.run('console.log("typeof a: " + typeof a)');
  assert.match(h.stdout(next.id), /typeof a: undefined/);
  const resets = h.stateResets();
  assert.match(String(h.meta(resets[resets.length - 1]!)!.failure), /died after restoring/);
});

test("BUNK-012: the retry cell's pre-cell checkpoint is replaced by one of the restored bindings", { skip }, async (t) => {
  const h = await harness(t);
  await h.run("let done = []");
  await h.run('done.push("a"); throw new Error("first")');
  await h.run('await jupyter.rollback(); done.push("a"); throw new Error("retry")');
  await h.run('await jupyter.rollback(); done.push("a"); throw new Error("retry")');
  const probe = await h.run('console.log("DONE " + JSON.stringify(done))');
  assert.match(h.stdout(probe.id), /DONE \["a"\]/);
  for (let i = 0; i < CHECKPOINT_KEEP + 1; i++) await h.run("1");
  const last = await h.run('const r = await jupyter.rollback(); console.log("AFTER " + JSON.stringify(done) + " " + r.from.count)');
  assert.match(h.stdout(last.id), /AFTER \[\] 4/);
});

test("BUNK-012: a checkpoint from an earlier runtime restores its copies, reports its references as lost, and does not throw", { skip }, async (t) => {
  const h = await harness(t);
  await h.run("function helper() { return 1 }; let x = 1");
  await h.run("x = 2; process.exit(9)");
  await h.run("x = 3; globalThis.y = 5");
  const probe = await h.run('const r = await jupyter.rollback(); console.log("R " + JSON.stringify([r.lost, x, typeof y, typeof helper]))');
  assert.match(h.stdout(probe.id), /R \[\["helper"\],1,"undefined","undefined"\]/);
  const again = await h.run("await jupyter.rollback({ to: 2 }); 1");
  assert.equal(again.reply.content.status, "ok");
});

test("BUNK-039 BUNK-012: a cell killed by an interrupt is a failed cell", { skip }, async (t) => {
  const h = await harness(t, { graceMs: BUSY_GRACE_MS });
  await h.run("let x = 1");
  await h.run('x = 2; throw new Error("e")');
  await h.run("x = 3");
  const busy = h.start(`${h.mark("BUSY")}; x = 4; while (true) {}`);
  await h.waitFile("BUSY");
  await h.interrupt();
  assert.equal((await busy.done()).content.ename, "Interrupted");
  await h.run("x = 5");
  const list = await h.run("console.log(JSON.stringify(await jupyter.checkpoints()))");
  const infos = JSON.parse(h.stdout(list.id).trim()) as { count: number; phase: string; failed: boolean }[];
  assert.equal(infos.find((c) => c.count === 4 && c.phase === "pre")?.failed, true);
  const probe = await h.run('await jupyter.rollback(); console.log("X " + x)');
  assert.match(h.stdout(probe.id), /X 3/);
});

test("BUNK-018 BUNK-012: a death during the pre-cell checkpoint makes a failed cell", { skip }, async (t) => {
  const h = await harness(t);
  await h.run("let x = 1");
  await h.run('throw new Error("e")');
  h.testHooks.runtimeCheckpoint = { phase: "pre", count: 3, exit: true };
  const died = await h.run("x = 3");
  assert.equal(died.reply.content.ename, "RuntimeExited");
  const probe = await h.run(ROLLBACK_PROBE);
  assert.match(h.stdout(probe.id), /most recent failed cell \[3\] has no kept checkpoint/);
});

test("BUNK-019 BUNK-012: a died cell is the default rollback target", { skip }, async (t) => {
  const h = await harness(t);
  await h.run("let x = 1");
  await h.run('x = 2; throw new Error("e")');
  await h.run("x = 3");
  await h.run("x = 4; process.exit(9)");
  await h.run("x = 5");
  const probe = await h.run('await jupyter.rollback(); console.log("X " + x)');
  assert.match(h.stdout(probe.id), /X 3/);
});
