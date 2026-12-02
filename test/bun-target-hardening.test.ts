// BunTarget review fixes against a real Bun: fd 3 frame authentication (BUNK-027), descendant SIGINT targeting
// (BUNK-037), delivery faults, and the interrupt-kill mapping (BUNK-018, BUNK-039).
import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BunTarget } from "../src/bun-target.ts";
import { Interrupted, type TargetEvents } from "../src/target.ts";
import { loadTypeStripper } from "../src/transform.ts";
import { hasBun } from "./bun.ts";
/** The kernel's last idle ps snapshot can still write into a scratch dir as it is removed (ENOTEMPTY on Linux). */
const RM_RETRIES = 20;
const RM_RETRY_MS = 50;

/** Removes `dir`, starting over when a late write refills it: rmSync's own maxRetries only retries the final rmdir. */
function removeScratch(dir: string): void {
  for (let attempt = 1; ; attempt++) {
    try {
      rmSync(dir, { recursive: true, force: true });
      return;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOTEMPTY" || attempt >= RM_RETRIES) throw err;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, RM_RETRY_MS);
    }
  }
}

await loadTypeStripper("esbuild");

const skip = !hasBun();
const POLL_MS = 10;
const FORGED_ID_LIMIT = 60;
const FAKE_DESCENDANT_PID = 424242;
const INTERRUPT_SIGNAL = "SIGINT";
/** On Linux a failing ps falls back to /proc (descendantPids), so the snapshot is never missing there. */
const NO_SNAPSHOT_UNREACHABLE_ON_LINUX = "a failing ps falls back to /proc on Linux, so there is always a snapshot";
const PROC_FALLBACK_LINUX_ONLY = "descendantPids falls back to /proc only on Linux";

type Launched = {
  target: BunTarget;
  streams: { name: string; text: string }[];
  dir: string;
  evaluate: (code: string, cell?: number) => ReturnType<BunTarget["evaluate"]>;
};

const TEST_PS_TIMEOUT_MS = 120_000;

async function launch(
  t: { after(fn: () => void): void },
  options: { psCommand?: string; handlers?: Partial<TargetEvents> } = {},
): Promise<Launched> {
  const streams: { name: string; text: string }[] = [];
  const dir = mkdtempSync(join(tmpdir(), "cdpk-harden-"));
  const target = await BunTarget.launch(
    {
      stream: (name, text) => void streams.push({ name, text }),
      message: () => {},
      exit: () => {},
      ...options.handlers,
    },
    // Generous bound: the gated fake ps blocks until the test opens the gate, and ps itself is slow under load.
    { psCommand: options.psCommand, psTimeoutMs: TEST_PS_TIMEOUT_MS },
  );
  t.after(() => {
    target.kill();
    removeScratch(dir);
  });
  const evaluate = (code: string, cell?: number) =>
    target.evaluate(target.transform(code, {}), cell === undefined ? undefined : { cell, executionCount: cell });
  return { target, streams, dir, evaluate };
}

async function waitFor(ready: () => boolean): Promise<void> {
  while (!ready()) await new Promise((r) => setTimeout(r, POLL_MS));
}

test("BUNK-027: a forged reply frame on fd 3 does not settle the cell's eval", { skip }, async (t) => {
  const { evaluate, target } = await launch(t);
  const { result } = await evaluate(`const fs = await import("node:fs");
for (let id = 1; id < ${FORGED_ID_LIMIT}; id++) fs.writeSync(3, JSON.stringify({ kind: "reply", id, result: { type: "undefined" } }) + "\\n");
7`);
  assert.equal(result.type, "number");
  await target.flush();
});

test("BUNK-027: a forged ready frame on fd 3 does not run onReady again", { skip }, async (t) => {
  const { evaluate, target, streams } = await launch(t);
  await evaluate(`const fs = await import("node:fs");
fs.writeSync(3, JSON.stringify({ kind: "ready" }) + "\\n");
fs.writeSync(2, "forged-ready-marker\\n");`);
  await target.flush();
  const copies = streams.filter((s) => s.name === "stderr" && s.text.includes("forged-ready-marker")).length;
  assert.equal(copies, 1);
});

test("BUNK-027: replies to the host's own requests still carry the nonce and settle", { skip }, async (t) => {
  const { evaluate, target } = await launch(t);
  assert.equal((await evaluate("1 + 1")).result.type, "number");
  await target.flush();
  assert.ok((await target.propertyNames("globalThis")).length > 0);
});

test("BUNK-025 BUNK-026: one throwing stream handler does not stop later output or flush", { skip }, async (t) => {
  let thrown = 0;
  const delivered: string[] = [];
  const { evaluate, target } = await launch(t, {
    handlers: {
      stream: (_name, text) => {
        if (text.includes("explode") && thrown++ === 0) throw new Error("injected delivery failure");
        delivered.push(text);
      },
    },
  });
  await evaluate('console.log("explode")');
  await target.flush();
  await evaluate('console.log("after-fault")');
  await target.flush();
  assert.equal(thrown, 1);
  assert.ok(delivered.join("").includes("after-fault"), `delivered: ${delivered.join("")}`);
  assert.equal(target.deliveryFaults, 1);
});

/**
 * A ps wrapper for the interrupt tests. Call number `gatedCall` (1 is the snapshot taken when the runtime is ready)
 * waits for `gate` and also lists one fake descendant of every direct child of the caller; the others just run ps.
 */
function gatedPs(dir: string, gate: string, gatedCall = 2): string {
  const ps = join(dir, "ps");
  const counter = join(dir, "ps-calls");
  writeFileSync(
    ps,
    `#!/bin/sh\nn=$(cat '${counter}' 2>/dev/null || echo 0)\nn=$((n+1))\necho $n > '${counter}'\n/bin/ps -A -o pid=,ppid=\n[ "$n" = "${gatedCall}" ] || exit 0\nwhile [ ! -f '${gate}' ]; do sleep 0.02; done\nparent=$PPID\n/bin/ps -A -o pid=,ppid= | awk -v p="$parent" '$2==p{print ${FAKE_DESCENDANT_PID}, $1}'\n`,
  );
  chmodSync(ps, 0o755);
  return ps;
}

/** A fake ps whose first call (the pre-cell snapshot) fails; later calls also list FAKE_DESCENDANT_PID as a child of bun. */
function firstCallFailsPs(dir: string): string {
  const ps = join(dir, "ps");
  const counter = join(dir, "ps-calls");
  writeFileSync(
    ps,
    `#!/bin/sh\nif [ ! -f '${counter}' ]; then echo 1 > '${counter}'; exit 1; fi\n/bin/ps -A -o pid=,ppid=\nparent=$PPID\n/bin/ps -A -o pid=,ppid= | awk -v p="$parent" '$2==p{print ${FAKE_DESCENDANT_PID}, $1}'\n`,
  );
  chmodSync(ps, 0o755);
  return ps;
}

/** Records SIGINTs sent to the fake descendant (nothing is really signalled); restored when the test ends. */
function recordInterrupts(t: { after(fn: () => void): void }): number[] {
  const sent: number[] = [];
  const real = process.kill;
  process.kill = ((pid: number, signal?: string | number) => {
    if (pid === FAKE_DESCENDANT_PID && signal === INTERRUPT_SIGNAL) {
      sent.push(pid);
      return true;
    }
    return real(pid, signal);
  }) as typeof process.kill;
  t.after(() => void (process.kill = real));
  return sent;
}

/** A cell that prints `started`, then polls for the `release` file. */
const holdUntil = (release: string) => `console.log("started");
const fs = await import("node:fs");
while (!fs.existsSync(${JSON.stringify(release)})) await new Promise((r) => setTimeout(r, ${POLL_MS}));`;

async function startedPrinted(streams: Launched["streams"]): Promise<void> {
  const seen = () => streams.filter((s) => s.text.includes("started")).length;
  const before = seen();
  await waitFor(() => seen() > before);
}

test("BUNK-037: descendants are signalled while the interrupted cell still runs", { skip }, async (t) => {
  const sent = recordInterrupts(t);
  const dir = mkdtempSync(join(tmpdir(), "cdpk-harden-ps-"));
  const psGate = join(dir, "ps-go");
  const h = await launch(t, { psCommand: gatedPs(dir, psGate) });
  // After launch, so it runs after the kill: hooks run first-in-first-out, and an idle snapshot may still be writing here.
  t.after(() => removeScratch(dir));
  const cell = h.evaluate(holdUntil(join(dir, "never")), 1);
  await startedPrinted(h.streams);
  const interrupting = h.target.interrupt();
  writeFileSync(psGate, "1");
  await interrupting;
  await assert.rejects(cell, Interrupted);
  assert.deepEqual(sent, [FAKE_DESCENDANT_PID]);
});

test("BUNK-038: an interrupt during the pre-cell snapshot wait interrupts that cell", { skip }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "cdpk-harden-ps-"));
  const psGate = join(dir, "ps-go");
  const ranMarker = join(dir, "cell-ran");
  // Call 1 is the snapshot the cell's evaluate waits on.
  const h = await launch(t, { psCommand: gatedPs(dir, psGate, 1) });
  // After launch, so it runs after the kill: hooks run first-in-first-out, and an idle snapshot may still be writing here.
  t.after(() => removeScratch(dir));
  const cell = h.evaluate(`await (await import("node:fs")).promises.writeFile(${JSON.stringify(ranMarker)}, "ran");`, 1);
  const outcome = cell.then(
    () => undefined,
    (err: unknown) => err,
  );
  await h.target.interrupt();
  writeFileSync(psGate, "1");
  assert.ok((await outcome) instanceof Interrupted, "the cell is interrupted");
  assert.ok(!existsSync(ranMarker), "the cell's code never ran");
});

test("BUNK-037: no SIGINT to descendants when the cell ended and another began before ps returned", { skip }, async (t) => {
  const sent = recordInterrupts(t);
  const dir = mkdtempSync(join(tmpdir(), "cdpk-harden-ps-"));
  const psGate = join(dir, "ps-go");
  const firstGo = join(dir, "first-go");
  const secondGo = join(dir, "second-go");
  const h = await launch(t, { psCommand: gatedPs(dir, psGate) });
  // After launch, so it runs after the kill: hooks run first-in-first-out, and an idle snapshot may still be writing here.
  t.after(() => removeScratch(dir));
  const first = h.evaluate(holdUntil(firstGo), 1);
  await startedPrinted(h.streams);
  const interrupting = h.target.interrupt();
  writeFileSync(firstGo, "1");
  await first;
  const second = h.evaluate(holdUntil(secondGo), 2);
  await startedPrinted(h.streams);
  writeFileSync(psGate, "1");
  await interrupting;
  assert.deepEqual(sent, []);
  writeFileSync(secondGo, "1");
  await second;
});

test("BUNK-037: a process present at cell start is not signalled by an interrupt of the cell", { skip }, async (t) => {
  const sent = recordInterrupts(t);
  const dir = mkdtempSync(join(tmpdir(), "cdpk-harden-ps-"));
  // Every ps call lists the fake descendant, so the snapshot taken before the cell holds it.
  const ps = join(dir, "ps");
  writeFileSync(ps, `#!/bin/sh\n/bin/ps -A -o pid=,ppid=\nparent=$PPID\n/bin/ps -A -o pid=,ppid= | awk -v p="$parent" '$2==p{print ${FAKE_DESCENDANT_PID}, $1}'\n`);
  chmodSync(ps, 0o755);
  const h = await launch(t, { psCommand: ps });
  // After launch, so it runs after the kill: hooks run first-in-first-out, and an idle snapshot may still be writing here.
  t.after(() => removeScratch(dir));
  const cell = h.evaluate(holdUntil(join(dir, "never")), 1);
  await startedPrinted(h.streams);
  await h.target.interrupt();
  await assert.rejects(cell, Interrupted);
  assert.deepEqual(sent, []);
});

test("BUNK-037: without a pre-cell snapshot an interrupt signals no descendant and says why", { skip: skip || (process.platform === "linux" && NO_SNAPSHOT_UNREACHABLE_ON_LINUX) }, async (t) => {
  const sent = recordInterrupts(t);
  const dir = mkdtempSync(join(tmpdir(), "cdpk-harden-ps-"));
  // The first call (the snapshot) fails; later ones list the fake descendant.
  const ps = firstCallFailsPs(dir);
  const logged: string[] = [];
  const realError = console.error;
  console.error = (...args: unknown[]) => void logged.push(args.join(" "));
  t.after(() => void (console.error = realError));
  const h = await launch(t, { psCommand: ps });
  // After launch, so it runs after the kill: hooks run first-in-first-out, and an idle snapshot may still be writing here.
  t.after(() => removeScratch(dir));
  const cell = h.evaluate(holdUntil(join(dir, "never")), 1);
  await startedPrinted(h.streams);
  await h.target.interrupt();
  await assert.rejects(cell, Interrupted);
  assert.deepEqual(sent, []);
  assert.ok(logged.some((l) => l.includes("snapshot")), `logged: ${logged.join(" | ")}`);
});

test("BUNK-037: on Linux a failed ps snapshot falls back to /proc, so a new descendant is still signalled", { skip: skip || (process.platform !== "linux" && PROC_FALLBACK_LINUX_ONLY) }, async (t) => {
  const sent = recordInterrupts(t);
  const dir = mkdtempSync(join(tmpdir(), "cdpk-harden-ps-"));
  // The first call (the snapshot) fails, so the snapshot comes from /proc, which has no fake descendant; later calls list it.
  const ps = firstCallFailsPs(dir);
  const logged: string[] = [];
  const realError = console.error;
  console.error = (...args: unknown[]) => void logged.push(args.join(" "));
  t.after(() => void (console.error = realError));
  const h = await launch(t, { psCommand: ps });
  // After launch, so it runs after the kill: hooks run first-in-first-out, and an idle snapshot may still be writing here.
  t.after(() => removeScratch(dir));
  const cell = h.evaluate(holdUntil(join(dir, "never")), 1);
  await startedPrinted(h.streams);
  await h.target.interrupt();
  await assert.rejects(cell, Interrupted);
  assert.deepEqual(sent, [FAKE_DESCENDANT_PID]);
  assert.ok(!logged.some((l) => l.includes("snapshot")), `logged: ${logged.join(" | ")}`);
});
