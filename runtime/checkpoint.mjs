// Checkpoints of the user's global bindings and their restore (BUNK-001..007,
// 012..017, 019, 020). No `bun:` import and no globals: everything it needs
// is injected, so test/checkpointer.test.ts runs it under Node against a
// plain object. Intrinsics come from the injected primordials (BUNK-035).

/** Why a binding is held as a live reference instead of a copy (BUNK-003). */
export const RefReason = Object.freeze({
  Accessor: "accessor",
  NonExtensible: "non-extensible",
  SymbolKey: "symbol-key",
  NonConfigurable: "non-configurable",
  Proxy: "proxy",
  Function: "function",
  Error: "error",
  Buffer: "buffer",
  Class: "class",
  Symbol: "symbol",
  TooLarge: "too-large",
  OverTotal: "over-total",
  NotCloneable: "not-cloneable",
  NonEnumerable: "non-enumerable",
  NamedProperty: "named-property",
});

const KIND_COPY = "copy";
const KIND_REF = "ref";
const HASH_RADIX = 16;
const HASH_LENGTH_SEPARATOR = ":";
/** The kernel's own globals; never user bindings. */
const INTERNAL_PREFIX = "__cdpk";
const NO_LIMIT = Number.POSITIVE_INFINITY;

export function createCheckpointer({ global, serialize, deserialize, hash, isProxy, hasNamedOwnProperties, primordials }) {
  if (typeof hasNamedOwnProperties !== "function") throw new TypeError("createCheckpointer needs hasNamedOwnProperties");
  const {
    Object, Map, Set, Array, Error, Buffer, Uint8Array, Date, RegExp, Number, String, Boolean, BigInt, ArrayBuffer, DataView, JSON,
  } = primordials;
  const { getOwnPropertyDescriptor, getOwnPropertyNames, getOwnPropertySymbols, getPrototypeOf, defineProperty, hasOwn, is, isExtensible } = Object;
  const deleteProperty = primordials.Reflect.deleteProperty;
  const isArray = Array.isArray;
  const mapForEach = Map.prototype.forEach;
  const setForEach = Set.prototype.forEach;
  const typedArrayProto = getPrototypeOf(Uint8Array.prototype);
  const typedArrayBufferGetter = getOwnPropertyDescriptor(typedArrayProto, "buffer").get;
  const viewBufferGetter = getOwnPropertyDescriptor(DataView.prototype, "buffer").get;
  const bufferLengthGetter = getOwnPropertyDescriptor(ArrayBuffer.prototype, "byteLength").get;

  const PLAIN_PROTOS = new Set([null, Object.prototype]);
  const LEAF_PROTOS = new Set([Date.prototype, RegExp.prototype, Number.prototype, String.prototype, Boolean.prototype, BigInt.prototype]);
  const LENGTH_KEY = "length";
  const LAST_INDEX_KEY = "lastIndex";
  const INDEX_KEY = /^(0|[1-9]\d*)$/;
  const BINARY_PROTOS = new Set([ArrayBuffer.prototype, DataView.prototype]);

  /** BUNK-001: the globals as they were when the kernel finished starting. */
  const baseline = new Map();
  for (const name of getOwnPropertyNames(global)) baseline.set(name, getOwnPropertyDescriptor(global, name));

  /** Per checkpoint id: the live references, and the hash of each copy (no live value). */
  const refTables = new Map();
  const hashTables = new Map();

  const sameDescriptor = (a, b) =>
    hasOwn(a, "value") || hasOwn(b, "value")
      ? hasOwn(a, "value") && hasOwn(b, "value") && is(a.value, b.value)
      : is(a.get, b.get) && is(a.set, b.set);

  /** BUNK-003: a name a cell made, or a configurable builtin it replaced; never NaN and the like. */
  function userBindingNames() {
    const names = [];
    for (const name of getOwnPropertyNames(global)) {
      if (name.startsWith(INTERNAL_PREFIX)) continue;
      const original = baseline.get(name);
      if (original === undefined) names.push(name);
      else if (original.configurable && !sameDescriptor(original, getOwnPropertyDescriptor(global, name))) names.push(name);
    }
    return names;
  }

  /** The ArrayBuffer whose bytes serialize writes for a buffer or view: a view's whole buffer, not its window. */
  function underlyingBuffer(value, proto) {
    if (proto === ArrayBuffer.prototype) return value;
    return proto === DataView.prototype ? viewBufferGetter.call(value) : typedArrayBufferGetter.call(value);
  }

  /** Own properties the deep copy rebuilds by itself: an array's length, a boxed string's length and indices, a fresh RegExp's lastIndex. */
  function isCopiedImplicitly(value, proto, key, descriptor) {
    if (key === LENGTH_KEY) return proto === Array.prototype || proto === String.prototype;
    if (proto === String.prototype) return INDEX_KEY.test(key) && Number(key) < value.length;
    return proto === RegExp.prototype && key === LAST_INDEX_KEY && descriptor.value === 0;
  }

  /**
   * BUNK-003/005/007: checks that `root` is plain data, by descriptors only
   * (no getter or trap runs: isProxy comes first). Returns null when it can
   * be copied, else `{ reason }`. The size is not estimated: the walk only
   * sums the distinct underlying buffers (BUNK-003), which serialize writes
   * whole; everything else is measured on the serialized bytes.
   */
  function walk(root, bindingMax, singleLeft) {
    let bufferBytes = 0;
    const buffers = new Set();
    const seen = new Set();
    const stack = [root];
    while (stack.length > 0) {
      const value = stack.pop();
      if (typeof value === "symbol") return { reason: RefReason.Symbol };
      if (typeof value === "function") return { reason: RefReason.Function };
      if (typeof value !== "object" || value === null) continue;
      if (seen.has(value)) continue;
      seen.add(value);
      if (isProxy(value)) return { reason: RefReason.Proxy };
      const proto = getPrototypeOf(value);
      const isBinary = proto !== null && (BINARY_PROTOS.has(proto) || getPrototypeOf(proto) === typedArrayProto);
      if (!PLAIN_PROTOS.has(proto) && proto !== Array.prototype && proto !== Map.prototype && proto !== Set.prototype && !isBinary && !LEAF_PROTOS.has(proto)) {
        if (value instanceof Error) return { reason: RefReason.Error };
        if (Buffer !== undefined && proto === Buffer.prototype) return { reason: RefReason.Buffer };
        return { reason: RefReason.Class };
      }
      if (!isExtensible(value)) return { reason: RefReason.NonExtensible };
      if (getOwnPropertySymbols(value).length > 0) return { reason: RefReason.SymbolKey };
      if (isBinary) {
        // A typed array's own names would list every index, so only the injected check may look at it.
        if (proto !== ArrayBuffer.prototype && proto !== DataView.prototype) {
          if (hasNamedOwnProperties(value)) return { reason: RefReason.NamedProperty };
        } else {
          const names = getOwnPropertyNames(value);
          if (names.length > 0) {
            let reason = RefReason.NamedProperty;
            for (const key of names) if (!hasOwn(getOwnPropertyDescriptor(value, key), "value")) reason = RefReason.Accessor;
            return { reason };
          }
        }
        const buffer = underlyingBuffer(value, proto);
        if (!buffers.has(buffer)) {
          buffers.add(buffer);
          bufferBytes += bufferLengthGetter.call(buffer);
          if (bufferBytes > bindingMax) return { reason: RefReason.TooLarge };
        }
        continue;
      }
      // Own string keys of every kind, so a getter on a Map or Set (which serialize also writes) is seen.
      const isLeaf = LEAF_PROTOS.has(proto);
      for (const key of getOwnPropertyNames(value)) {
        const descriptor = getOwnPropertyDescriptor(value, key);
        // serialize would invoke an accessor, running user code: keep such a value as a reference (BUNK-007).
        if (!hasOwn(descriptor, "value")) return { reason: RefReason.Accessor };
        if (isCopiedImplicitly(value, proto, key, descriptor)) continue;
        if (isLeaf) return { reason: RefReason.NamedProperty };
        if (!descriptor.enumerable) return { reason: RefReason.NonEnumerable };
        stack.push(descriptor.value);
      }
      if (proto === Map.prototype) {
        mapForEach.call(value, (entry, key) => stack.push(key, entry));
      } else if (proto === Set.prototype) {
        setForEach.call(value, (entry) => stack.push(entry));
      }
    }
    return bufferBytes > singleLeft ? { reason: RefReason.OverTotal } : null;
  }

  /** `{ ref: {reason, message?} }` or `{ bytes }`: the checkpoint's view of one data value. */
  function classify(value, bindingMax, singleLeft) {
    let verdict;
    try {
      verdict = walk(value, bindingMax, singleLeft);
    } catch (err) {
      return { ref: { reason: RefReason.NotCloneable, message: errorText(err) } };
    }
    if (verdict !== null) return { ref: verdict };
    let bytes;
    try {
      bytes = serialize(value);
    } catch (err) {
      // BUNK-006: the cell runs as it would without checkpoints.
      return { ref: { reason: RefReason.NotCloneable, message: errorText(err) } };
    }
    if (bytes.length > bindingMax) return { ref: { reason: RefReason.TooLarge } };
    if (bytes.length > singleLeft) return { ref: { reason: RefReason.OverTotal } };
    return { bytes };
  }

  const errorText = (err) => (err instanceof Error ? err.message : String(err));

  function prune(ids) {
    for (const table of [refTables, hashTables]) {
      for (const id of [...table.keys()]) if (!ids.includes(id)) table.delete(id);
    }
  }

  /** The checkpoint op's body (BUNK-001..007): bindings, plus the new blobs back to back. */
  function take(request) {
    const { ckpt, base = null, keep = [], limits = {} } = request;
    prune([...keep, ckpt]);
    const bindingMax = limits.binding ?? NO_LIMIT;
    let singleLeft = limits.single ?? NO_LIMIT;
    const baseRefs = base === null ? undefined : refTables.get(base);
    const baseHashes = base === null || !hashTables.has(base) ? new Set() : new Set(hashTables.get(base).values());
    const refs = new Map();
    const hashes = new Map();
    const bindings = [];
    const blobs = [];
    let total = 0;
    for (const name of userBindingNames()) {
      const descriptor = getOwnPropertyDescriptor(global, name);
      let ref = null;
      if (!hasOwn(descriptor, "value")) ref = { reason: RefReason.Accessor };
      else if (!descriptor.configurable) ref = { reason: RefReason.NonConfigurable };
      else {
        const verdict = classify(descriptor.value, bindingMax, singleLeft);
        if (verdict.ref !== undefined) ref = verdict.ref;
        else {
          const { bytes } = verdict;
          singleLeft -= bytes.length;
          const digest = `${hash(bytes).toString(HASH_RADIX)}${HASH_LENGTH_SEPARATOR}${bytes.length}`;
          hashes.set(name, digest);
          let blob = null;
          if (!baseHashes.has(digest)) {
            blob = [total, bytes.length];
            blobs.push(bytes);
            total += bytes.length;
          }
          bindings.push({ name, kind: KIND_COPY, hash: digest, bytes: bytes.length, blob });
          continue;
        }
      }
      refs.set(name, descriptor);
      const before = baseRefs?.get(name);
      bindings.push({
        name,
        kind: KIND_REF,
        reason: ref.reason,
        changed: before === undefined || !sameDescriptor(before, descriptor),
        ...(ref.message === undefined ? {} : { message: ref.message }),
      });
    }
    refTables.set(ckpt, refs);
    hashTables.set(ckpt, hashes);
    const binary = new Uint8Array(total);
    for (let i = 0, at = 0; i < blobs.length; at += blobs[i].length, i++) binary.set(blobs[i], at);
    return { bindings, binary };
  }

  const BLOCKED_REASON = "the property is not configurable";
  const WRITE_DELETE = "delete";
  const WRITE_DEFINE = "define";
  const WRITE_VALUE = "value";
  const WRITE_NONE = "none";

  /** How `target` (null: delete) can be put on `name`, or null when the current property blocks it. */
  function writeMode(name, target) {
    const current = getOwnPropertyDescriptor(global, name);
    if (current === undefined || current.configurable) return target === null ? WRITE_DELETE : WRITE_DEFINE;
    if (target === null) return null;
    if (sameDescriptor(current, target)) return WRITE_NONE;
    if (hasOwn(current, "value") && current.writable && hasOwn(target, "value")) return WRITE_VALUE;
    return null;
  }

  const DELETE_REFUSED_REASON = "the runtime refused to delete it";
  const GONE_REASON = "the live reference died with an earlier runtime";

  /** Performs one planned write; returns null on success, else why the runtime refused it. */
  function perform({ name, target, mode }) {
    try {
      if (mode === WRITE_NONE) return null;
      if (mode === WRITE_DELETE) return deleteProperty(global, name) ? null : DELETE_REFUSED_REASON;
      defineProperty(global, name, mode === WRITE_VALUE ? { value: target.value } : target);
      return null;
    } catch (err) {
      return errorText(err);
    }
  }

  /**
   * BUNK-012..014, 019, 020: puts the bindings of a checkpoint back. `keep`
   * (the caller's) wins over everything. `declared` is the calling cell's own
   * names: restored like any other, or assigned `undefined` (`cleared`) when
   * the checkpoint has none, rather than deleted. A name whose property
   * cannot take the write is left unchanged and listed in `blocked`. `atomic`
   * (rollback): a copy that cannot be restored or a reference that is gone
   * throws before anything changes. Otherwise (after a death) each failed
   * name, blocked ones included, is `lost`.
   */
  function applyRestore(payload, binary, { keep = [], declared = [], atomic }) {
    const keepSet = new Set(keep);
    const declaredSet = new Set(declared);
    const current = userBindingNames();
    const gone = payload.gone ?? [];
    const checkpointNames = new Set([...payload.copies.map((c) => c.name), ...payload.refs, ...gone]);
    const kept = keep.filter((name) => checkpointNames.has(name) || current.includes(name));

    const lost = [];
    const blocked = [];
    const removals = [];
    const clears = [];
    const writes = [];
    const plan = (list, name, target, extra = {}) => {
      const mode = writeMode(name, target);
      if (mode === null) blocked.push({ name, reason: BLOCKED_REASON });
      else list.push({ name, target, mode, ...extra });
    };

    for (const name of current) {
      if (checkpointNames.has(name) || keepSet.has(name)) continue;
      if (declaredSet.has(name)) plan(clears, name, { value: undefined, writable: true, enumerable: true, configurable: true });
      else plan(removals, name, baseline.get(name) ?? null);
    }
    for (const { name, blob } of payload.copies) {
      if (keepSet.has(name)) continue;
      let value;
      try {
        value = deserialize(binary.subarray(blob[0], blob[0] + blob[1]));
      } catch (err) {
        lost.push({ name, reason: `the copy could not be restored: ${errorText(err)}` });
        continue;
      }
      plan(writes, name, { value, writable: true, enumerable: true, configurable: true }, { ref: false });
    }
    const held = refTables.get(payload.ckpt);
    for (const name of payload.refs) {
      if (keepSet.has(name)) continue;
      const saved = held?.get(name);
      if (saved === undefined) {
        lost.push({ name, reason: "the live reference is gone" });
        continue;
      }
      plan(writes, name, { ...saved, configurable: true }, { ref: true });
    }

    const goneLost = [];
    for (const name of gone) if (!keepSet.has(name)) goneLost.push({ name, reason: GONE_REASON });
    if (atomic && lost.length > 0) {
      const names = lost.map((l) => l.name);
      throw new Error(
        `rollback changed nothing; could not restore ${lost.map((l) => `${l.name} (${l.reason})`).join(", ")}; ` +
          `pass keep: ${JSON.stringify(names)} to jupyter.rollback to leave them unchanged and restore the rest`,
      );
    }
    lost.push(...goneLost);
    const removed = [];
    const cleared = [];
    const restored = [];
    const referenceOnly = [];
    const applied = (list, done, onDone) => {
      for (const item of list) {
        const failure = perform(item);
        if (failure !== null) blocked.push({ name: item.name, reason: failure });
        else {
          done.push(item.name);
          onDone?.(item);
        }
      }
    };
    applied(removals, removed);
    applied(clears, cleared);
    applied(writes, restored, (item) => {
      if (item.ref) referenceOnly.push(item.name);
    });
    if (!atomic) {
      lost.push(...blocked);
      blocked.length = 0;
    }
    return { restored, removed, cleared, blocked, referenceOnly, kept, lost };
  }

  return { userBindingNames, take, applyRestore };
}
