// CheckpointStore (src/checkpoints.ts): bounds, protection, listing, attribution.
import { test } from "node:test";
import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import {
  type Binding,
  BindingKind,
  CellStatus,
  type Checkpoint,
  CheckpointPhase,
  type CheckpointPhaseName,
  CheckpointStore,
} from "../src/checkpoints.ts";

const copy = (hash: string, bytes: number): Binding => ({ kind: BindingKind.Copy, hash, bytes, lastAssignedBy: null });
const ref = (reason: string, changed = true): Binding => ({ kind: BindingKind.Ref, bytes: 0, reason, changed, lastAssignedBy: null });

function take(
  store: CheckpointStore,
  runtime: number,
  count: number,
  phase: CheckpointPhaseName,
  bindings: Record<string, Binding>,
  blobs: Record<string, number> = {},
  ranBetween: number | null = null,
): Checkpoint {
  const cp: Checkpoint = { id: store.nextId(), count, phase, runtime, bindings: new Map(Object.entries(bindings)) };
  store.add(cp, new Map(Object.entries(blobs).map(([h, n]) => [h, Buffer.alloc(n)])), ranBetween);
  return cp;
}

test("BUNK-005: keep / total bytes / protected set incl. failed pre", () => {
  const store = new CheckpointStore({ keep: 0, total: 100 });
  const rt1 = store.newRuntime();
  const failedPre = take(store, rt1, 1, CheckpointPhase.Pre, { a: copy("a:10", 10) }, { "a:10": 10 });
  store.setStatus(1, CellStatus.Error);
  take(store, rt1, 1, CheckpointPhase.Post, { a: copy("b:10", 10) }, { "b:10": 10 });
  take(store, rt1, 2, CheckpointPhase.Pre, { a: copy("c:10", 10) }, { "c:10": 10 });
  take(store, rt1, 2, CheckpointPhase.Post, { a: copy("d:10", 10) }, { "d:10": 10 });
  // keep=0: only the protected checkpoints stay; the older post goes, the failed cell's pre stays.
  assert.deepEqual(store.keptIds().includes(failedPre.id), true);
  assert.equal(store.post(1), undefined);
  assert.equal(store.latestFailedPre(), failedPre);
  assert.deepEqual(store.keptPreCounts(), [1, 2]);

  // the newest checkpoint is protected even when it is from a newer runtime.
  const rt2 = store.newRuntime();
  const fromRt1 = store.newestFrom(rt1)!;
  assert.equal(fromRt1.runtime, rt1);
  take(store, rt2, 3, CheckpointPhase.Pre, { a: ref("function") });
  assert.ok(store.keptIds().includes(store.newestFrom(rt2)!.id));
  assert.equal(store.newest()!.count, 3);
});

const addSimple = (store: CheckpointStore, runtime: number, count: number, phase: CheckpointPhaseName): Checkpoint => {
  const hash = `${phase}${count}:1`;
  return take(store, runtime, count, phase, { x: copy(hash, 1) }, { [hash]: 1 });
};
const kept = (store: CheckpointStore): string[] => store.list().map((c) => `${c.phase}${c.count}`);

test("BUNK-005: protected checkpoints do not count towards CHECKPOINT_KEEP (failed@3 then ok 4..9)", () => {
  const store = new CheckpointStore();
  const rt = store.newRuntime();
  addSimple(store, rt, 3, CheckpointPhase.Pre);
  store.setStatus(3, CellStatus.Error);
  addSimple(store, rt, 3, CheckpointPhase.Post);
  for (let c = 4; c <= 9; c++) {
    addSimple(store, rt, c, CheckpointPhase.Pre);
    store.setStatus(c, CellStatus.Ok);
    addSimple(store, rt, c, CheckpointPhase.Post);
  }
  assert.deepEqual(kept(store), ["pre3", "post7", "pre8", "post8", "pre9", "post9"]);
});

test("BUNK-005: a failed retry leaves the first failure's pre-cell checkpoint kept and rollback-able", () => {
  const store = new CheckpointStore();
  const rt = store.newRuntime();
  addSimple(store, rt, 5, CheckpointPhase.Pre);
  store.setStatus(5, CellStatus.Error);
  addSimple(store, rt, 5, CheckpointPhase.Post);
  addSimple(store, rt, 6, CheckpointPhase.Pre);
  store.setStatus(6, CellStatus.Error);
  addSimple(store, rt, 6, CheckpointPhase.Post);
  assert.deepEqual(store.keptPreCounts(), [5, 6]);
  assert.equal(store.pre(5)?.count, 5);
});

test("BUNK-005: the total bytes bound still evicts unprotected checkpoints beyond keep", () => {
  const store = new CheckpointStore({ keep: 10, total: 3 });
  const rt = store.newRuntime();
  for (let c = 1; c <= 3; c++) {
    addSimple(store, rt, c, CheckpointPhase.Pre);
    addSimple(store, rt, c, CheckpointPhase.Post);
  }
  assert.ok(store.totalBytes() <= 3);
  assert.deepEqual(kept(store), ["post2", "pre3", "post3"]);
});

test("BUNK-005 BUNK-012: a died cell is a failed cell: default rollback target, protected, listed as failed", () => {
  const store = new CheckpointStore({ keep: 0, total: 1000 });
  const rt = store.newRuntime();
  addSimple(store, rt, 1, CheckpointPhase.Pre);
  store.setStatus(1, CellStatus.Error);
  addSimple(store, rt, 1, CheckpointPhase.Post);
  const diedPre = addSimple(store, rt, 2, CheckpointPhase.Pre);
  store.setStatus(2, CellStatus.Died);
  addSimple(store, rt, 3, CheckpointPhase.Pre);
  store.setStatus(3, CellStatus.Ok);
  addSimple(store, rt, 3, CheckpointPhase.Post);
  assert.equal(store.latestFailedPre(), diedPre);
  assert.ok(store.keptIds().includes(diedPre.id));
  assert.equal(store.list().find((c) => c.count === 2)?.failed, true);
  assert.equal(store.list().find((c) => c.count === 3)?.failed, false);
});

test("BUNK-012 BUNK-015: failed counts: the latest, and those whose pre-cell checkpoint is kept", () => {
  const store = new CheckpointStore({ keep: 10, total: 1000 });
  const rt = store.newRuntime();
  addSimple(store, rt, 1, CheckpointPhase.Pre);
  store.setStatus(1, CellStatus.Error);
  addSimple(store, rt, 1, CheckpointPhase.Post);
  store.setStatus(2, CellStatus.Died); // no pre-cell checkpoint was taken for it
  addSimple(store, rt, 3, CheckpointPhase.Pre);
  store.setStatus(3, CellStatus.Ok);
  assert.equal(store.latestFailedCount(), 2);
  assert.deepEqual(store.failedCountsWithPre(), [1]);
  assert.equal(store.latestFailedPre(), undefined);
});

test("BUNK-005: total bytes bound drops unprotected checkpoints; blobs are refcounted", () => {
  const store = new CheckpointStore({ keep: 10, total: 25 });
  const rt = store.newRuntime();
  take(store, rt, 1, CheckpointPhase.Pre, { a: copy("x:10", 10) }, { "x:10": 10 });
  take(store, rt, 1, CheckpointPhase.Post, { a: copy("x:10", 10) }, { "x:10": 10 }); // same blob
  assert.equal(store.totalBytes(), 10);
  take(store, rt, 2, CheckpointPhase.Pre, { a: copy("y:10", 10) }, { "y:10": 10 });
  assert.equal(store.totalBytes(), 20);
  take(store, rt, 2, CheckpointPhase.Post, { a: copy("z:10", 10) }, { "z:10": 10 });
  // 30 > 25: pre 1 goes but its blob is still held by post 1; post 1 goes next and frees it.
  assert.equal(store.pre(1), undefined);
  assert.equal(store.post(1), undefined);
  assert.equal(store.blob("x:10"), undefined);
  assert.equal(store.totalBytes(), 20);
  // a dedup'd blob (not in `blobs`) is taken from the store
  const dedup = take(store, rt, 3, CheckpointPhase.Pre, { a: copy("z:10", 10) });
  assert.ok(dedup.bindings.has("a"));
  assert.throws(() => take(store, rt, 4, CheckpointPhase.Pre, { a: copy("nope:1", 1) }), /no blob/);
});

test("BUNK-016: list fields", () => {
  const store = new CheckpointStore();
  const rt = store.newRuntime();
  take(store, rt, 7, CheckpointPhase.Pre, { n: copy("h:5", 5), f: ref("function") }, { "h:5": 5 });
  take(store, rt, 7, CheckpointPhase.Post, { n: copy("h:5", 5) }, {});
  store.setStatus(7, CellStatus.Error);
  assert.deepEqual(store.list(), [
    { count: 7, phase: "pre", failed: true, names: ["n", "f"], referenceOnly: ["f"], bytes: 5 },
    { count: 7, phase: "post", failed: true, names: ["n"], referenceOnly: [], bytes: 5 },
  ]);
  assert.equal(store.statusOf(7), CellStatus.Error);
});

test("BUNK-021 lastAssignedBy: silent -> null, timer-only change -> null, unchanged inherits", () => {
  const store = new CheckpointStore();
  const rt = store.newRuntime();
  take(store, rt, 1, CheckpointPhase.Pre, { a: copy("a:1", 1), r: ref("class") }, { "a:1": 1 }, null);
  // cell 1 ran: a and r changed
  const post1 = take(store, rt, 1, CheckpointPhase.Post, { a: copy("b:1", 1), r: ref("class", true) }, { "b:1": 1 }, 1);
  assert.equal(post1.bindings.get("a")!.lastAssignedBy, 1);
  assert.equal(post1.bindings.get("r")!.lastAssignedBy, 1);
  // cell 2 changes only `a`; r is unchanged and inherits
  const post2 = take(store, rt, 2, CheckpointPhase.Post, { a: copy("c:1", 1), r: ref("class", false) }, { "c:1": 1 }, 2);
  assert.equal(post2.bindings.get("a")!.lastAssignedBy, 2);
  assert.equal(post2.bindings.get("r")!.lastAssignedBy, 1);
  // silent request or timer-only change: null
  const post3 = take(store, rt, 3, CheckpointPhase.Pre, { a: copy("d:1", 1), r: ref("class", false) }, { "d:1": 1 }, null);
  assert.equal(post3.bindings.get("a")!.lastAssignedBy, null);
  assert.equal(post3.bindings.get("r")!.lastAssignedBy, 1);
  // unchanged inherits null too
  const post4 = take(store, rt, 4, CheckpointPhase.Pre, { a: copy("d:1", 1), r: ref("class", false) }, {}, 4);
  assert.equal(post4.bindings.get("a")!.lastAssignedBy, null);
});

test("markUnrestorable and clear", () => {
  const store = new CheckpointStore();
  const rt = store.newRuntime();
  const cp = take(store, rt, 1, CheckpointPhase.Pre, { a: copy("a:1", 1) }, { "a:1": 1 });
  store.markUnrestorable(cp.id, "restore failed");
  assert.equal(store.newest()!.unrestorable, "restore failed");
  const rt2 = store.newRuntime();
  const other = take(store, rt2, 2, CheckpointPhase.Pre, { a: copy("a:1", 1) });
  const mine = take(store, rt2, 2, CheckpointPhase.Post, { a: copy("a:1", 1) });
  store.markRuntimeUnrestorable(rt2, "died after restoring");
  assert.equal(other.unrestorable, "died after restoring");
  assert.equal(mine.unrestorable, "died after restoring");
  assert.equal(cp.unrestorable, "restore failed");
  store.setStatus(1, CellStatus.Error);
  const before = store.nextId();
  store.clear();
  assert.deepEqual(store.keptIds(), []);
  assert.equal(store.totalBytes(), 0);
  assert.equal(store.statusOf(1), undefined);
  assert.equal(store.latestFailedPre(), undefined);
  assert.ok(store.nextId() > before);
});

test("BUNK-012: replacePre makes the new checkpoint the pre of its count, one pre per count, blobs refcounted", () => {
  const store = new CheckpointStore();
  const rt = store.newRuntime();
  take(store, rt, 1, CheckpointPhase.Pre, { x: copy("a:1", 1) }, { "a:1": 1 });
  take(store, rt, 1, CheckpointPhase.Post, { x: copy("b:1", 1) }, { "b:1": 1 });
  const old = take(store, rt, 2, CheckpointPhase.Pre, { x: copy("b:1", 1), y: copy("c:1", 1) }, { "c:1": 1 });
  assert.equal(store.pre(2), old);
  const fresh: Checkpoint = { id: store.nextId(), count: 2, phase: CheckpointPhase.Pre, runtime: rt, bindings: new Map([["x", copy("a:1", 1)]]) };
  store.replacePre(2, fresh, new Map(), 2);
  assert.equal(store.pre(2), fresh);
  assert.deepEqual(kept(store), ["pre1", "post1", "pre2"]);
  assert.equal(store.blob("c:1"), undefined, "the old pre's own blob is released");
  assert.ok(store.blob("a:1") && store.blob("b:1"));
  assert.equal(store.newest(), fresh);
});

test("BUNK-012: replacePre reuses the old pre's blobs without dropping them, and keeps the failed pre protected", () => {
  const store = new CheckpointStore({ keep: 0, total: 100 });
  const rt = store.newRuntime();
  take(store, rt, 1, CheckpointPhase.Pre, { x: copy("a:1", 1) }, { "a:1": 1 });
  store.setStatus(1, CellStatus.Error);
  const old = take(store, rt, 2, CheckpointPhase.Pre, { x: copy("d:1", 1) }, { "d:1": 1 });
  const fresh: Checkpoint = { id: store.nextId(), count: 2, phase: CheckpointPhase.Pre, runtime: rt, bindings: new Map([["x", copy("d:1", 1)]]) };
  store.replacePre(2, fresh, new Map(), 1);
  assert.equal(store.pre(2), fresh);
  assert.notEqual(store.pre(2), old);
  assert.ok(store.blob("d:1"), "shared blob survives the old pre's release");
  assert.ok(store.pre(1), "the failed cell's pre stays protected");
  assert.equal(store.list().filter((c) => c.count === 2).length, 1);
});
