// The checkpoint engine (runtime/checkpoint.mjs), under Node with its
// dependencies injected: a plain object stands in for globalThis, so no test
// touches the real one. The end-to-end behaviour on Bun is in test/e2e_robust.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { types } from "node:util";
import { deserialize, serialize } from "node:v8";
import * as primordials from "../runtime/primordials.mjs";
import {
  createCheckpointer,
  type CheckpointBinding,
  type CopyBinding,
  type RefBinding,
  type RestorePayload,
} from "../runtime/checkpoint.mjs";

const BIG = Number.MAX_SAFE_INTEGER;
const HASH_ALGORITHM = "sha1";

function fixedGlobal(): Record<string, unknown> {
  const global: Record<string, unknown> = {};
  const baseline = (name: string, value: unknown, configurable: boolean) =>
    Object.defineProperty(global, name, { value, writable: configurable, enumerable: false, configurable });
  baseline("NaN", NaN, false);
  baseline("Bun", { version: "x" }, false);
  baseline("JSON", { parse: () => 1 }, true);
  baseline("__cdpk", { member: 1 }, false);
  return global;
}

interface Env {
  global: Record<string, unknown>;
  cp: ReturnType<typeof createCheckpointer>;
  serializeCalls: unknown[];
}

const INDEX_KEY = /^(0|[1-9]\d*)$/;
const hasNamedKeys = (v: object) => Object.getOwnPropertyNames(v).some((k) => !INDEX_KEY.test(k));

function setup(
  options: { serialize?: (v: unknown) => Uint8Array; global?: Record<string, unknown>; hasNamedOwnProperties?: (v: object) => boolean } = {},
): Env {
  const global = options.global ?? fixedGlobal();
  const serializeCalls: unknown[] = [];
  const cp = createCheckpointer({
    global,
    serialize: (v) => {
      serializeCalls.push(v);
      return (options.serialize ?? serialize)(v);
    },
    deserialize: (b) => deserialize(Buffer.from(b)),
    hash: (b) => createHash(HASH_ALGORITHM).update(b).digest("hex"),
    isProxy: types.isProxy,
    hasNamedOwnProperties: options.hasNamedOwnProperties ?? hasNamedKeys,
    primordials,
  });
  return { global, cp, serializeCalls };
}

function bind(global: Record<string, unknown>, name: string, value: unknown) {
  Object.defineProperty(global, name, { value, writable: true, enumerable: true, configurable: true });
}

const byName = (bindings: CheckpointBinding[], name: string): CheckpointBinding => {
  const found = bindings.find((b) => b.name === name);
  assert.ok(found, `binding ${name}`);
  return found;
};
const asRef = (b: CheckpointBinding) => {
  assert.equal(b.kind, "ref", `${b.name} kind`);
  return b as RefBinding;
};
const asCopy = (b: CheckpointBinding) => {
  assert.equal(b.kind, "copy", `${b.name} kind`);
  return b as CopyBinding;
};

function payloadOf(ckpt: number, bindings: CheckpointBinding[]): RestorePayload {
  return {
    ckpt,
    copies: bindings.filter((b): b is CopyBinding => b.kind === "copy" && b.blob !== null).map((b) => ({ name: b.name, blob: b.blob! })),
    refs: bindings.filter((b) => b.kind === "ref").map((b) => b.name),
  };
}

class Widget {
  x = 1;
}
class Boom extends Error {}

test("BUNK-003: class instance, Error subclass, Buffer, function -> ref; Map/Set/Date/RegExp/plain/null-proto/typed array -> copy", () => {
  const { global, cp } = setup();
  const nullProto = Object.create(null);
  nullProto.k = 1;
  const values: Record<string, unknown> = {
    inst: new Widget(), err: new Boom("x"), buf: Buffer.from("hi"), fn: () => 1, nested: { list: [new Widget()] },
    map: new Map([["a", { b: 1 }]]), set: new Set([1, 2]), date: new Date(0), re: /a+/g, plain: { a: [1, 2, { b: "c" }] },
    nullProto, typed: new Uint8Array([1, 2, 3]), num: 4, str: "s", big: 5n, undef: undefined, nul: null, boxed: Object(3),
  };
  for (const [name, value] of Object.entries(values)) bind(global, name, value);
  const { bindings } = cp.take({ ckpt: 1, limits: { binding: BIG, single: BIG } });
  const refs: Record<string, string> = { inst: "class", err: "error", buf: "buffer", fn: "function", nested: "class" };
  for (const [name, reason] of Object.entries(refs)) assert.equal(asRef(byName(bindings, name)).reason, reason, name);
  for (const name of Object.keys(values).filter((n) => !(n in refs))) asCopy(byName(bindings, name));
});

test("BUNK-003: a value the old per-entry estimate would reject but whose real serialized size fits is a copy", () => {
  const { global, cp } = setup();
  const numbers = Array.from({ length: 200 }, (_, i) => i % 7);
  const realSize = serialize(numbers).length;
  const binding = realSize + 1;
  assert.ok(binding < numbers.length * 16, "an estimate of 16 bytes per element would exceed the limit");
  bind(global, "nums", numbers);
  asCopy(byName(cp.take({ ckpt: 1, limits: { binding, single: BIG } }).bindings, "nums"));
});

test("BUNK-003 BUNK-005: a view of a buffer larger than the limit is too-large, an over-budget buffer over-total, without serialize", () => {
  const { global, cp, serializeCalls } = setup();
  const buffer = new ArrayBuffer(5000);
  bind(global, "view", new Uint8Array(buffer).subarray(0, 1));
  bind(global, "dv", { inner: new DataView(buffer, 0, 1) });
  const { bindings } = cp.take({ ckpt: 1, limits: { binding: 1000, single: BIG } });
  assert.equal(asRef(byName(bindings, "view")).reason, "too-large");
  assert.equal(asRef(byName(bindings, "dv")).reason, "too-large");
  assert.equal(serializeCalls.length, 0, "the buffer length decides, serialize is never called");

  const second = setup();
  bind(second.global, "buf", new ArrayBuffer(500));
  assert.equal(asRef(byName(second.cp.take({ ckpt: 1, limits: { binding: BIG, single: 300 } }).bindings, "buf")).reason, "over-total");
  assert.equal(second.serializeCalls.length, 0);
});

test("BUNK-005: over-total once the single budget is used, measured in real serialized bytes", () => {
  const { global, cp, serializeCalls } = setup();
  const one = serialize("y".repeat(100)).length;
  for (const name of ["a", "b", "c"]) bind(global, name, "y".repeat(100));
  const { bindings } = cp.take({ ckpt: 1, limits: { binding: BIG, single: one * 2 + 1 } });
  assert.deepEqual(bindings.map((b) => [b.name, b.kind === "ref" ? b.reason : "copy"]), [["a", "copy"], ["b", "copy"], ["c", "over-total"]]);
  assert.equal(serializeCalls.length, 3, "the last was serialized, then classified on its real size");
});

test("BUNK-005: a copy whose real size is over the binding limit is too-large", () => {
  const { global, cp } = setup({ serialize: () => new Uint8Array(5000) });
  bind(global, "small", 1);
  assert.equal(asRef(byName(cp.take({ ckpt: 1, limits: { binding: 1000, single: BIG } }).bindings, "small")).reason, "too-large");
});

test("BUNK-006: serialize throw -> ref not-cloneable with message", () => {
  const { global, cp } = setup({
    serialize: () => {
      throw new Error("cannot clone this");
    },
  });
  bind(global, "p", { a: 1 });
  const ref = asRef(byName(cp.take({ ckpt: 1, limits: { binding: BIG, single: BIG } }).bindings, "p"));
  assert.equal(ref.reason, "not-cloneable");
  assert.match(ref.message ?? "", /cannot clone this/);
});

test("BUNK-007: no top-level getter or nested proxy trap runs; bindings Object.is-identical after", () => {
  const { global, cp } = setup();
  const traps: string[] = [];
  const handler = new Proxy({}, { get: (_t, trap) => (traps.push(String(trap)), undefined) });
  let getterRuns = 0;
  Object.defineProperty(global, "lazy", { get: () => ++getterRuns, set: () => {}, enumerable: true, configurable: true });
  const topProxy = new Proxy({ a: 1 }, handler);
  const nested = { inner: new Proxy([1], handler) };
  bind(global, "topProxy", topProxy);
  bind(global, "nested", nested);
  const before = Object.getOwnPropertyDescriptors(global);
  const { bindings } = cp.take({ ckpt: 1, limits: { binding: BIG, single: BIG } });
  assert.deepEqual([asRef(byName(bindings, "lazy")).reason, asRef(byName(bindings, "topProxy")).reason, asRef(byName(bindings, "nested")).reason], ["accessor", "proxy", "proxy"]);
  assert.equal(getterRuns, 0);
  assert.deepEqual(traps, []);
  const after = Object.getOwnPropertyDescriptors(global);
  assert.deepEqual(Object.keys(after), Object.keys(before));
  for (const key of Object.keys(before)) {
    assert.ok(Object.is(after[key].value, before[key].value) && after[key].get === before[key].get, key);
  }
});

test("BUNK-007: a nested getter is never run; the binding is a reference", () => {
  const { global, cp, serializeCalls } = setup();
  let runs = 0;
  bind(global, "lazy", { get g() { return ++runs; } });
  const ref = asRef(byName(cp.take({ ckpt: 1, limits: { binding: BIG, single: BIG } }).bindings, "lazy"));
  assert.equal(ref.reason, "accessor");
  assert.equal(runs, 0);
  assert.equal(serializeCalls.length, 0);
});

test("BUNK-007: a getter on a Map or Set own property is never run; the binding is a reference (accessor)", () => {
  const { global, cp, serializeCalls } = setup();
  const runs = { map: 0, set: 0, nestedMap: 0, nestedSet: 0 };
  const withGetter = <T extends object>(target: T, key: keyof typeof runs): T => {
    Object.defineProperty(target, "g", { get: () => ++runs[key], enumerable: false, configurable: true });
    return target;
  };
  bind(global, "map", withGetter(new Map([[1, 2]]), "map"));
  bind(global, "set", withGetter(new Set([1]), "set"));
  bind(global, "nestedMap", { m: withGetter(new Map(), "nestedMap") });
  bind(global, "nestedSet", [withGetter(new Set(), "nestedSet")]);
  const { bindings } = cp.take({ ckpt: 1, limits: { binding: BIG, single: BIG } });
  for (const name of ["map", "set", "nestedMap", "nestedSet"]) assert.equal(asRef(byName(bindings, name)).reason, "accessor", name);
  assert.deepEqual(runs, { map: 0, set: 0, nestedMap: 0, nestedSet: 0 });
  assert.equal(serializeCalls.length, 0);
});

test("BUNK-007: frozen, sealed and non-extensible objects, top-level or nested, are references (non-extensible)", () => {
  const { global, cp } = setup();
  bind(global, "frozen", Object.freeze({ z: 1 }));
  bind(global, "sealed", Object.seal({ z: 1 }));
  bind(global, "prevented", Object.preventExtensions([1]));
  bind(global, "nestedFrozen", { inner: Object.freeze([1]) });
  bind(global, "frozenMap", Object.freeze(new Map()));
  bind(global, "frozenView", Object.freeze(new Uint8Array(0)));
  bind(global, "ok", { z: 1 });
  const { bindings } = cp.take({ ckpt: 1, limits: { binding: BIG, single: BIG } });
  for (const name of ["frozen", "sealed", "prevented", "nestedFrozen", "frozenMap", "frozenView"]) {
    assert.equal(asRef(byName(bindings, name)).reason, "non-extensible", name);
  }
  asCopy(byName(bindings, "ok"));
});

test("BUNK-007: an object with an own symbol-keyed property, top-level or nested, is a reference (symbol-key)", () => {
  const { global, cp } = setup();
  bind(global, "sym", { x: 1, [Symbol("s")]: 2 });
  bind(global, "nested", { list: [{ [Symbol("s")]: 1 }] });
  const { bindings } = cp.take({ ckpt: 1, limits: { binding: BIG, single: BIG } });
  assert.equal(asRef(byName(bindings, "sym")).reason, "symbol-key");
  assert.equal(asRef(byName(bindings, "nested")).reason, "symbol-key");
});

test("BUNK-012: applyRestore removes added, assigns fresh copies, reassigns refs, reports", () => {
  const { global, cp } = setup();
  const original = { items: [1, { deep: true }] };
  const fn = () => "kept";
  bind(global, "data", original);
  bind(global, "fn", fn);
  bind(global, "gone", 1);
  const request = { ckpt: 1, limits: { binding: BIG, single: BIG } };
  const { bindings, binary } = cp.take(request);
  bind(global, "gone", 2);
  bind(global, "data", { items: ["changed"] });
  bind(global, "fn", () => "replaced");
  bind(global, "added", 9);
  global.gone = 2;
  const checkpointNames = bindings.filter((b) => b.name !== "gone");
  const payload = payloadOf(1, bindings);
  const result = cp.applyRestore(payload, binary, { atomic: true });
  assert.deepEqual(global.data, original);
  assert.notEqual(global.data, original, "a fresh copy, not the live object");
  assert.equal(global.fn, fn, "the recorded reference itself");
  assert.equal("added" in global, false);
  assert.equal(global.gone, 1);
  assert.deepEqual(result.removed, ["added"]);
  assert.deepEqual([...result.restored].sort(), ["data", "fn", "gone"]);
  assert.deepEqual(result.referenceOnly, ["fn"]);
  assert.deepEqual(result.lost, []);
  assert.equal(checkpointNames.length, 2);
  const restored = Object.getOwnPropertyDescriptor(global, "data");
  assert.ok(restored?.configurable && restored.writable && restored.enumerable, "restored bindings are configurable (BUNK-017)");
});

test("BUNK-014: keep leaves names unchanged, even a name the calling cell declares", () => {
  const { global, cp } = setup();
  bind(global, "progress", 1);
  bind(global, "other", 1);
  const { bindings, binary } = cp.take({ ckpt: 1, limits: { binding: BIG, single: BIG } });
  bind(global, "progress", 50);
  bind(global, "other", 50);
  bind(global, "mine", "cell var");
  bind(global, "keptAdded", "stays");
  const result = cp.applyRestore(payloadOf(1, bindings), binary, { atomic: true, keep: ["progress", "keptAdded", "mine"], declared: ["mine", "progress"] });
  assert.equal(global.progress, 50);
  assert.equal(global.other, 1);
  assert.equal(global.mine, "cell var", "keep beats declared");
  assert.equal(global.keptAdded, "stays");
  assert.deepEqual(result.kept.sort(), ["keptAdded", "mine", "progress"]);
  assert.deepEqual(result.removed, []);
  assert.deepEqual(result.cleared, []);
});

test("BUNK-012: a declared name with a checkpoint value gets that value; one the checkpoint lacks becomes undefined and is listed as cleared", () => {
  const { global, cp } = setup();
  bind(global, "had", 1);
  const { bindings, binary } = cp.take({ ckpt: 1, limits: { binding: BIG, single: BIG } });
  bind(global, "had", 2);
  bind(global, "fresh", 3);
  bind(global, "plain", 4);
  const result = cp.applyRestore(payloadOf(1, bindings), binary, { atomic: true, declared: ["had", "fresh"] });
  assert.equal(global.had, 1, "restored, not left alone");
  assert.ok("fresh" in global && global.fresh === undefined, "assigned undefined, not deleted");
  assert.deepEqual(Object.getOwnPropertyDescriptor(global, "fresh"), { value: undefined, writable: true, enumerable: true, configurable: true });
  assert.equal("plain" in global, false, "an undeclared added name is deleted");
  assert.deepEqual(result.cleared, ["fresh"]);
  assert.deepEqual(result.removed, ["plain"]);
  assert.deepEqual(result.restored, ["had"]);
});

test("BUNK-012: an unchanged non-configurable reference binding does not stop rollback: it counts as restored, the rest is restored", () => {
  const { global, cp } = setup();
  bind(global, "a", 1);
  Object.defineProperty(global, "API", { value: "x" });
  const { bindings, binary } = cp.take({ ckpt: 1, limits: { binding: BIG, single: BIG } });
  assert.equal(asRef(byName(bindings, "API")).reason, "non-configurable");
  bind(global, "added", 1);
  global.a = 2;
  const result = cp.applyRestore(payloadOf(1, bindings), binary, { atomic: true });
  assert.equal("added" in global, false);
  assert.equal(global.a, 1);
  assert.equal(global.API, "x");
  assert.deepEqual(result.blocked, []);
  assert.deepEqual([...result.restored].sort(), ["API", "a"]);
});

test("BUNK-012: a non-configurable binding with a different value is blocked, the others are restored", () => {
  const { global, cp } = setup();
  bind(global, "a", 1);
  bind(global, "b", 1);
  const { bindings, binary } = cp.take({ ckpt: 1, limits: { binding: BIG, single: BIG } });
  bind(global, "b", 2);
  Object.defineProperty(global, "a", { value: 5, writable: false, enumerable: true, configurable: false });
  bind(global, "added", 1);
  const result = cp.applyRestore(payloadOf(1, bindings), binary, { atomic: true });
  assert.equal(global.b, 1);
  assert.equal(global.a, 5, "left unchanged");
  assert.equal("added" in global, false);
  assert.deepEqual(result.blocked, [{ name: "a", reason: "the property is not configurable" }]);
});

test("BUNK-012: a non-configurable writable data binding with a changed value is restored by writing its value", () => {
  const { global, cp } = setup();
  bind(global, "a", 1);
  const { bindings, binary } = cp.take({ ckpt: 1, limits: { binding: BIG, single: BIG } });
  Object.defineProperty(global, "a", { value: 5, writable: true, enumerable: true, configurable: false });
  const result = cp.applyRestore(payloadOf(1, bindings), binary, { atomic: true });
  assert.equal(global.a, 1);
  assert.equal(Object.getOwnPropertyDescriptor(global, "a")?.configurable, false);
  assert.deepEqual(result.restored, ["a"]);
  assert.deepEqual(result.blocked, []);
});

test("BUNK-012: an added non-configurable binding cannot be deleted and is blocked", () => {
  const { global, cp } = setup();
  const { bindings, binary } = cp.take({ ckpt: 1, limits: { binding: BIG, single: BIG } });
  Object.defineProperty(global, "stuck", { value: 1, writable: true, enumerable: true, configurable: false });
  bind(global, "added", 1);
  const result = cp.applyRestore(payloadOf(1, bindings), binary, { atomic: true });
  assert.equal(global.stuck, 1);
  assert.equal("added" in global, false);
  assert.deepEqual(result.blocked, [{ name: "stuck", reason: "the property is not configurable" }]);
  assert.deepEqual(result.removed, ["added"]);
});

test("BUNK-012 BUNK-019: after a death, a blocked name is reported in lost with a reason", () => {
  const source = setup();
  bind(source.global, "a", 1);
  const { bindings, binary } = source.cp.take({ ckpt: 1, limits: { binding: BIG, single: BIG } });
  const fresh = setup();
  Object.defineProperty(fresh.global, "a", { value: 9, writable: false, enumerable: true, configurable: false });
  const result = fresh.cp.applyRestore(payloadOf(1, bindings), binary, { atomic: false });
  assert.deepEqual(result.lost.map((l) => l.name), ["a"]);
  assert.ok(result.lost[0].reason.length > 0);
  assert.equal(fresh.global.a, 9);
});

test("BUNK-012: a failed deserialize still throws atomically before anything changes", () => {
  const { global, cp } = setup();
  bind(global, "a", { v: 1 });
  bind(global, "b", { v: 1 });
  const { bindings, binary } = cp.take({ ckpt: 1, limits: { binding: BIG, single: BIG } });
  const corrupt = new Uint8Array(binary);
  const [offset, length] = (byName(bindings, "b") as CopyBinding).blob!;
  corrupt.fill(0xff, offset, offset + length);
  bind(global, "a", { v: 2 });
  bind(global, "added", 1);
  assert.throws(() => cp.applyRestore(payloadOf(1, bindings), corrupt, { atomic: true }), /rollback changed nothing.*\bb\b/);
  assert.deepEqual(global.a, { v: 2 });
  assert.equal("added" in global, true);
});

test("BUNK-019 BUNK-020: per-binding restore (atomic:false), one bad blob lost, the rest restored", () => {
  const source = setup();
  bind(source.global, "good", { v: 1 });
  bind(source.global, "bad", { v: 2 });
  bind(source.global, "also", [3]);
  const { bindings, binary } = source.cp.take({ ckpt: 1, limits: { binding: BIG, single: BIG } });
  const corrupt = new Uint8Array(binary);
  const [offset, length] = (byName(bindings, "bad") as CopyBinding).blob!;
  corrupt.fill(0xff, offset, offset + length);

  const fresh = setup();
  const result = fresh.cp.applyRestore(payloadOf(1, bindings), corrupt, { atomic: false });
  assert.deepEqual(fresh.global.good, { v: 1 });
  assert.deepEqual(fresh.global.also, [3]);
  assert.equal("bad" in fresh.global, false);
  assert.deepEqual([...result.restored].sort(), ["also", "good"]);
  assert.deepEqual(result.lost.map((l) => l.name), ["bad"]);
  assert.ok(result.lost[0].reason.length > 0);
});

test("BUNK-019: a ref the runtime no longer holds is lost, not an error", () => {
  const fresh = setup();
  const result = fresh.cp.applyRestore({ ckpt: 7, copies: [], refs: ["f"] }, new Uint8Array(0), { atomic: false });
  assert.deepEqual(result.lost.map((l) => l.name), ["f"]);
});

test("BUNK-003: blob is null when the hash is in hashTables[base]; refs report changed", () => {
  const { global, cp } = setup();
  const fn = () => 1;
  bind(global, "same", { v: 1 });
  bind(global, "moves", { v: 1 });
  bind(global, "f", fn);
  bind(global, "g", () => 2);
  const first = cp.take({ ckpt: 1, base: null, keep: [], limits: { binding: BIG, single: BIG } });
  assert.ok(first.bindings.filter((b) => b.kind === "copy").every((b) => (b as CopyBinding).blob !== null), "no base, no dedup");
  assert.ok(first.bindings.filter((b) => b.kind === "ref").every((b) => (b as RefBinding).changed), "no base: changed");
  bind(global, "moves", { v: 2 });
  bind(global, "g", () => 3);
  const second = cp.take({ ckpt: 2, base: 1, keep: [1], limits: { binding: BIG, single: BIG } });
  assert.equal(asCopy(byName(second.bindings, "same")).blob, null);
  assert.notEqual(asCopy(byName(second.bindings, "moves")).blob, null);
  assert.equal(asCopy(byName(second.bindings, "same")).hash, asCopy(byName(first.bindings, "same")).hash);
  assert.equal(asRef(byName(second.bindings, "f")).changed, false);
  assert.equal(asRef(byName(second.bindings, "g")).changed, true);
  assert.equal(second.binary.length, asCopy(byName(second.bindings, "moves")).bytes, "binary holds only the new blobs");
});

test("BUNK-003: NaN is never a binding; names starting with __cdpk are ignored", () => {
  const { global, cp } = setup();
  assert.deepEqual(cp.userBindingNames(), []);
  bind(global, "__cdpk_extra", 1);
  bind(global, "__cdpkOther", 1);
  bind(global, "mine", 1);
  assert.deepEqual(cp.userBindingNames(), ["mine"]);
});

test("BUNK-012: a replaced configurable builtin is a binding and removing it restores the baseline descriptor", () => {
  const { global, cp } = setup();
  const baseline = Object.getOwnPropertyDescriptor(global, "JSON");
  const { bindings, binary } = cp.take({ ckpt: 1, limits: { binding: BIG, single: BIG } });
  assert.equal(bindings.length, 0);
  bind(global, "JSON", { replaced: true });
  assert.deepEqual(cp.userBindingNames(), ["JSON"]);
  const result = cp.applyRestore(payloadOf(1, bindings), binary, { atomic: true });
  assert.deepEqual(result.removed, ["JSON"]);
  assert.deepEqual(Object.getOwnPropertyDescriptor(global, "JSON"), baseline);
  assert.deepEqual(cp.userBindingNames(), []);
});

test("BUNK-005: tables are pruned to keep plus the new checkpoint", () => {
  const { global, cp } = setup();
  const fn = () => 1;
  bind(global, "same", { v: 1 });
  bind(global, "f", fn);
  const limits = { binding: BIG, single: BIG };
  cp.take({ ckpt: 1, limits });
  cp.take({ ckpt: 2, base: 1, keep: [1], limits });
  const third = cp.take({ ckpt: 3, base: 1, keep: [2], limits });
  assert.notEqual(asCopy(byName(third.bindings, "same")).blob, null, "checkpoint 1 was pruned, so nothing to dedup against");
  assert.equal(asRef(byName(third.bindings, "f")).changed, true, "its reference table is gone too");
  const lost = cp.applyRestore({ ckpt: 1, copies: [], refs: ["f"] }, new Uint8Array(0), { atomic: false });
  assert.deepEqual(lost.lost.map((l) => l.name), ["f"]);
  const kept = cp.applyRestore({ ckpt: 2, copies: [], refs: ["f"] }, new Uint8Array(0), { atomic: false });
  assert.deepEqual(kept.restored, ["f"]);
});

function refReasonOf(value: unknown, options: Parameters<typeof setup>[0] = {}): string | null {
  const { global, cp } = setup(options);
  bind(global, "v", value);
  const binding = byName(cp.take({ ckpt: 1, limits: { binding: BIG, single: BIG } }).bindings, "v");
  return binding.kind === "ref" ? (binding as RefBinding).reason : null;
}

const withProps = <T extends object>(value: T, props: PropertyDescriptorMap): T => Object.defineProperties(value, props);
const HIDDEN = { value: 1, enumerable: false, writable: true, configurable: true };
const EXPANDO = { value: 1, enumerable: true, writable: true, configurable: true };

test("BUNK-007: a non-enumerable own data property on a plain object, Map or Set makes it reference-only", () => {
  assert.equal(refReasonOf(withProps({ a: 1 }, { hidden: HIDDEN })), "non-enumerable");
  assert.equal(refReasonOf(withProps(new Map([[1, 2]]), { hidden: HIDDEN })), "non-enumerable");
  assert.equal(refReasonOf(withProps(new Set([1]), { hidden: HIDDEN })), "non-enumerable");
});

test("BUNK-007: an array with only its length is a copy; a non-enumerable extra makes it reference-only", () => {
  assert.equal(refReasonOf([1, 2, 3]), null);
  assert.equal(refReasonOf(withProps([1], { hidden: HIDDEN })), "non-enumerable");
});

test("BUNK-007: a Date, RegExp or boxed primitive with an own named property is reference-only", () => {
  assert.equal(refReasonOf(withProps(new Date(0), { tag: EXPANDO })), "named-property");
  assert.equal(refReasonOf(withProps(/a/g, { tag: EXPANDO })), "named-property");
  assert.equal(refReasonOf(withProps(Object(3), { tag: EXPANDO })), "named-property");
  assert.equal(refReasonOf(withProps(Object("str"), { tag: EXPANDO })), "named-property");
});

test("BUNK-007: a boxed string, a RegExp at lastIndex 0 and a plain Date are copies; a moved lastIndex is not", () => {
  assert.equal(refReasonOf(Object("str")), null);
  assert.equal(refReasonOf(/a/g), null);
  assert.equal(refReasonOf(new Date(0)), null);
  const moved = /a/g;
  moved.lastIndex = 2;
  assert.equal(refReasonOf(moved), "named-property");
});

test("BUNK-007: an ArrayBuffer or DataView with an expando is reference-only", () => {
  assert.equal(refReasonOf(withProps(new ArrayBuffer(4), { tag: EXPANDO })), "named-property");
  assert.equal(refReasonOf(withProps(new DataView(new ArrayBuffer(4)), { tag: EXPANDO })), "named-property");
  assert.equal(refReasonOf(new ArrayBuffer(4)), null);
});

test("BUNK-007: an accessor on an ArrayBuffer makes it reference-only and the getter does not run", () => {
  let runs = 0;
  const buffer = withProps(new ArrayBuffer(4), { sneaky: { get: () => ++runs, enumerable: true, configurable: true } });
  assert.equal(refReasonOf(buffer), "accessor");
  assert.equal(runs, 0);
});

test("BUNK-007: a typed array is judged by the injected hasNamedOwnProperties, which is consulted", () => {
  const consulted: unknown[] = [];
  const verdict = (answer: boolean) => (v: object) => {
    consulted.push(v);
    return answer;
  };
  const typed = new Uint8Array(4);
  assert.equal(refReasonOf(typed, { hasNamedOwnProperties: verdict(true) }), "named-property");
  assert.equal(consulted[0], typed);
  assert.equal(refReasonOf(typed, { hasNamedOwnProperties: verdict(false) }), null);
});

test("BUNK-007: createCheckpointer throws a TypeError without hasNamedOwnProperties", () => {
  assert.throws(
    () => createCheckpointer({ global: fixedGlobal(), serialize, deserialize: (b: Uint8Array) => deserialize(Buffer.from(b)), hash: () => "h", isProxy: types.isProxy, primordials } as never),
    TypeError,
  );
});

const NOT_CONFIGURABLE_REASON = "the property is not configurable";

test("BUNK-012: atomic restore that must add a name onto a non-extensible global blocks it with the real TypeError text", () => {
  const source = setup();
  bind(source.global, "a", 1);
  const { bindings, binary } = source.cp.take({ ckpt: 1, limits: { binding: BIG, single: BIG } });
  const target = setup();
  Object.preventExtensions(target.global);
  const result = target.cp.applyRestore(payloadOf(1, bindings), binary, { atomic: true });
  assert.equal(result.blocked.length, 1);
  assert.equal(result.blocked[0].name, "a");
  assert.match(result.blocked[0].reason, /extensible/i);
  assert.notEqual(result.blocked[0].reason, NOT_CONFIGURABLE_REASON);
});

test("BUNK-012: a non-configurable block carries the not-configurable reason", () => {
  const { global, cp } = setup();
  const { bindings, binary } = cp.take({ ckpt: 1, limits: { binding: BIG, single: BIG } });
  Object.defineProperty(global, "stuck", { value: 1, writable: true, enumerable: true, configurable: false });
  const result = cp.applyRestore(payloadOf(1, bindings), binary, { atomic: true });
  assert.deepEqual(result.blocked, [{ name: "stuck", reason: NOT_CONFIGURABLE_REASON }]);
});

test("BUNK-012: after a death, lost carries the real reason of each refused write", () => {
  const source = setup();
  bind(source.global, "a", 1);
  const { bindings, binary } = source.cp.take({ ckpt: 1, limits: { binding: BIG, single: BIG } });
  const target = setup();
  Object.preventExtensions(target.global);
  const result = target.cp.applyRestore(payloadOf(1, bindings), binary, { atomic: false });
  assert.equal(result.lost[0].name, "a");
  assert.match(result.lost[0].reason, /extensible/i);
});

const GONE_REASON = "the live reference died with an earlier runtime";

test("BUNK-012: gone names are lost with the earlier-runtime reason, left unchanged, and the copies are restored without throwing", () => {
  const { global, cp } = setup();
  bind(global, "a", 1);
  bind(global, "live", { current: true });
  const { bindings, binary } = cp.take({ ckpt: 1, limits: { binding: BIG, single: BIG } });
  global.a = 2;
  const payload = { ...payloadOf(1, bindings), gone: ["live", "absent"] };
  payload.copies = payload.copies.filter((c) => c.name === "a");
  const result = cp.applyRestore(payload, binary, { atomic: true });
  assert.equal(global.a, 1);
  assert.deepEqual(global.live, { current: true }, "unchanged, not deleted");
  assert.equal("absent" in global, false);
  assert.deepEqual(result.lost, [
    { name: "live", reason: GONE_REASON },
    { name: "absent", reason: GONE_REASON },
  ]);
  assert.deepEqual(result.restored, ["a"]);
});

test("BUNK-012: a gone name that keep names is reported as kept, not lost", () => {
  const { global, cp } = setup();
  bind(global, "live", 1);
  const { binary } = cp.take({ ckpt: 1, limits: { binding: BIG, single: BIG } });
  const result = cp.applyRestore({ ckpt: 1, copies: [], refs: [], gone: ["live"] }, binary, { atomic: true, keep: ["live"] });
  assert.deepEqual(result.lost, []);
  assert.deepEqual(result.kept, ["live"]);
});

test("BUNK-012: the atomic refusal message names keep as the way out", () => {
  const { global, cp } = setup();
  bind(global, "f", () => 1);
  const { bindings, binary } = cp.take({ ckpt: 1, limits: { binding: BIG, single: BIG } });
  const fresh = setup();
  assert.throws(
    () => fresh.cp.applyRestore(payloadOf(1, bindings), binary, { atomic: true }),
    (err: Error) => /keep/.test(err.message) && /jupyter\.rollback/.test(err.message),
  );
});
