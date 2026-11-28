# Bun kernel robustness: low-level design

Contract: [bun-kernel-robustness-requirements.md](bun-kernel-robustness-requirements.md) (BUNK-001..043).
Evidence: the robustness (`R-*`), snapshot-replay, test and dependency audits, kept outside this repository. Base `32de801`, branch `zh-bun-kernel-hardening`. Line numbers are from that base.
Revision 3: incorporates the design review and re-review (section 12 holds both resolution tables).

Goal: the Bun target runs Jupyter notebooks. It must lose no output, stay usable
after one failed cell, and resume from the failed cell using a checkpoint taken just before it ran.

Design rules:
- Use the simplest mechanism that meets the spec.
- Add no runtime npm dependency.
- Name every magic value as a constant.
- Never swallow an error; at least log it.
- Tag each BUNK id in a code comment where it is implemented (`// BUNK-012`).
- No new test may assert on wall-clock time or use a sleep to order events.

---

## 0. Probes (Bun 1.4.5, macOS arm64)

The probe scripts were throwaway and are not kept; this table records what they showed. All ran on Bun 1.4.5.

| # | Question | Result |
|---|---|---|
| P1 | `bun:jsc` `serialize`/`deserialize` | Both exist. `serialize(v)` → `SharedArrayBuffer`; `{binaryType:"nodebuffer"}` → `Buffer`. Map/BigInt/Date round-trip `deepEquals` true. Cycles are kept. `deserialize(buf.subarray(o,l))` works. |
| P1 | Unclonable values | Function → `DataCloneError: The object can not be cloned.`; Symbol → `DataCloneError`; Proxy, nested or not → `DataCloneError` with 0 trap calls. Detached `ArrayBuffer` → `DataCloneError` (review). A nested throwing getter makes `serialize` throw that error (review). |
| P1 | Silent fidelity loss | Class instance comes back as a plain `Object`, methods lost. Buffer comes back as `Uint8Array`. `class MyErr extends Error {code=7}` comes back as `Error`, `code` lost (review). |
| P1 | Getters | A getter on a serialized object is invoked (`getterInvoked: 1`). |
| P1 | `Bun.hash` | 64-bit wyhash `bigint`. Serializing a 64 MiB `Uint8Array` took 162 ms at load average ~86. |
| P1 | Indirect-eval `var` | Configurable and deletable, and `var` works again after delete. Strict-mode assignment to a deleted var → `ReferenceError` (review). |
| P1 | Global quirks (review) | `self` is the only baseline accessor. `NaN !== NaN`. Non-configurable globals are `Infinity`, `undefined`, `NaN` and `Bun`; redefining one throws `TypeError`. |
| P1 | `AsyncLocalStorage` | The store carries through `setTimeout`, `setInterval`, `queueMicrotask` and `await`. Outside it is `undefined`. The `uncaughtException` handler sees the throwing timer's store; the `unhandledRejection` handler sees `null`. With both handlers set, the process stays alive. |
| P2 | `--no-install` | Flag exists. Against a local stub registry with notebook `bunfig.toml` `auto="force"`: no flag → 1 request; `--no-install` → 0 requests. Both print `Cannot find package 'left-pad-cdpk-probe' imported from …`. |
| P3 | Awaited native writers vs a later `fs.writeSync(1)`, slow reader, 1 MiB each | `Bun.write(Bun.stdout)`, `` Bun.$ ``, `FileSink.flush()` and `Bun.spawn({stdout:"inherit"}).exited` all arrived ordered and complete. |
| P4 | `spawn(..., {detached:true})` | bun becomes the group leader (pgid = pid). Its child shares the pgid. `process.kill(-pid,"SIGKILL")` kills both. |
| P5 | `ps -A -o pid=,ppid=` | Works on macOS; procps on Linux takes the same flags. |
| P6 | Environment (review) | After `delete process.env.X`, `Bun.spawnSync` with no env still passes X. fd 3 is not inherited by `execSync`, `Bun.spawnSync` or `Bun.$` children. |

---

## 1. Architecture

```
kernel host (Node)                                          runtime (Bun, detached: own process group)
 src/kernel-core.ts  hooks: beforeCell/afterCell, restored, late; "interrupted before run" flag
 src/kernel.ts       owns one CheckpointStore per kernel process
 src/checkpoints.ts  (new) store, eviction, lastAssignedBy, cell status
 src/late-output.ts  (new) hold-for-next-cell buffer
 src/bun-target.ts   fd-3 FrameReader, hello/nonce, killpg, descendant SIGINT, checkpoint-interrupt state
                     machine (ckptStart, defer, escalate), per-binding restore + one clean relaunch
      │ fd 3 (both directions): JSON lines; "binary":N honoured only where the receiver expects it
      │ fd 1/2: native writers and children only; markers carry a per-session nonce sent over fd 3
      │ fd 0: input replies only (unchanged)
 runtime/frames.mjs (new, shared host+runtime)        runtime/bootstrap.mjs, bun-channel.mjs, evaluator.mjs
 runtime/primordials.mjs (new)                        runtime/checkpoint.mjs (new, no bun: import; deps injected)
```

JS-level output (`console.*`, `process.stdout/stderr.write`) goes over fd 3 as ordered `stream` messages
(BUNK-025). The pipes carry only native writers and inherited child output. The two paths are ordered against
each other by the existing gated barrier markers, which now carry the nonce (BUNK-027).

Rollback and listing are runtime-initiated fd-3 calls answered by the host. Restore after a death uses the
same payload shape and the same `applyRestore`, so there is one restore transport. Rollback runs it in `atomic`
mode (all or nothing). Restore after death runs it per binding (BUNK-019/020).

### 1.1 Constants

```ts
// src/checkpoints.ts
export const CHECKPOINT_KEEP = 3;
export const CHECKPOINT_BINDING_MAX_BYTES = 64 * 2 ** 20;
export const CHECKPOINT_TOTAL_MAX_BYTES = 512 * 2 ** 20;
/** BUNK-005: one checkpoint's deep copies; /4 so the four protected checkpoints fit inside the total. */
export const CHECKPOINT_SINGLE_MAX_BYTES = CHECKPOINT_TOTAL_MAX_BYTES / 4;
export const CheckpointPhase = { Pre: "pre", Post: "post" } as const;
export const BindingKind = { Copy: "copy", Ref: "ref" } as const;
export const CellStatus = { Ok: "ok", Error: "error", Died: "died" } as const;
// src/late-output.ts
export const LATE_OUTPUT_MAX_BYTES = 2 ** 20;
export const LATE_PARENTS_KEEP = 64;
// src/bun-target.ts
export const INTERRUPT_GRACE_MS = 500;            // unchanged; also the BUNK-042 escalation delay
export const EXIT_DRAIN_MAX_MS = 2_000;           // safety cap; killpg normally closes the pipes first
/** Re-review M1: a restore that hasn't replied by then counts as a BUNK-041 failure. */
export const RESTORE_TIMEOUT_MS = 60_000;         // same order as START_TIMEOUT_MS (target-api.ts)
export const MARKER_NONCE_BYTES = 8;
export const BUN_NO_INSTALL_FLAG = "--no-install";
/** Ops whose reply carries a binary payload (H4). */
export const BINARY_REPLY_OPS = new Set(["checkpoint"]);
// src/kernel-core.ts
export const INTERRUPT_ENAME = "Interrupted";     // BUNK-038
export const RUNTIME_EXITED_ENAME = "RuntimeExited";
// src/transform.ts
export const EVAL_NAMES_TAG = "cdpk:names=";      // H2; runtime/evaluator.mjs repeats it, unit test keeps them equal
```

The runtime receives the byte limits in each `checkpoint` request, so the host is the single source of truth.

### 1.2 Interface additions (src/target-api.ts)

```ts
export interface CellInfo { seq: number; executionCount: number | null }
export interface CellNotice { text: string; metadata?: CdpParams }
export interface RestoreReport {
  from: { count: number | null; phase: "pre" | "post"; cellStatus: "ok" | "error" | "died" | null } | null;
  restored: string[]; lost: { name: string; cell: number | null }[]; failure?: string;   // failure: BUNK-041
}
export class RuntimeExited extends Error {                                   // BUNK-018
  override name = "RuntimeExited";
  constructor(readonly runtime: string, readonly code: number | null, readonly signal: string | null) {
    super(signal ? `${runtime} was killed by ${signal}` : `${runtime} exited with code ${code}`);
  }
}
interface KernelTarget {
  evaluate(script: string, context?: { cell: number; executionCount: number | null }): Promise<EvaluateResult>;
  broadcastResult(n: number, r: RemoteObject): Promise<void | { error: ErrorContentLike }>;   // BUNK-033
  beforeCell?(cell: CellInfo): Promise<CellNotice[]>;                                       // BUNK-001, 042
  afterCell?(cell: CellInfo, status: "ok" | "error"): Promise<CellNotice[]>;                // BUNK-002, 011, 042
  readonly restored?: RestoreReport;                                                        // BUNK-019..021, 041
  readonly restoresState?: boolean;                                                         // re-review L5
  readonly holdsLateOutput?: boolean;                                                       // BUNK-026
}
interface TargetEvents {
  exit(code: number | null, note?: string, reason?: ExitReason, signal?: string | null): void;
  late?(cell: number, name: "stdout" | "stderr", text: string): void;                       // BUNK-026
}
```

All additions are optional, so the node, deno, workerd, celld and browser targets keep their behaviour.

---

## 2. Checkpoints (BUNK-001..017, 042)

### 2.1 What a user binding is (runtime/checkpoint.mjs)

`createCheckpointer({ global, serialize, deserialize, hash, isProxy, primordials })` is created once at the
end of bootstrap.mjs, just before `startChannel`. Its dependencies are injected so that
`test/checkpointer.test.ts` can run it under Node.

At creation it captures `baseline: Map<name, descriptor>` for every own string key of `globalThis`.

`userBindingNames()` returns the own string keys of `globalThis` that are either:
- (a) absent from `baseline` and not starting with `__cdpk`; or
- (b) in `baseline` as a **configurable** data property whose current value fails `Object.is` against the
  baseline value. This counts a cell that replaced a builtin and never counts `NaN` (H3). Non-configurable
  baseline names (`NaN`, `Infinity`, `undefined`, `Bun`) are never bindings.

Symbol keys are ignored, and the docs say so.

### 2.2 Classification (BUNK-003, 005, 006, 007)

For each name, in order, `classify` assigns nothing:

1. `desc = getOwnPropertyDescriptor(globalThis, name)`.
   - Accessor → `ref`, reason `accessor`.
   - Non-configurable data property → `ref`, reason `non-configurable` (H3: it can't be redefined).
2. `walk(desc.value, budget)` checks the value is plain data and estimates its size (M1, L1, L2).
   - It walks by descriptors only, with a `Set` for cycles.
   - For every object it calls `isProxy` **first**, so no trap runs (L2). A proxy → `ref`, reason `proxy`.
   - Allowed: primitives except Symbol, and objects whose prototype is **exactly** one of `null`,
     `Object.prototype`, `Array.prototype`, `Map.prototype`, `Set.prototype`, `Date.prototype`,
     `RegExp.prototype`, `ArrayBuffer.prototype`, `DataView.prototype`, a typed-array prototype, or a boxed
     primitive prototype.
   - Not allowed:
     - `Error` and its subclasses are `ref` (L1: serialize drops the class and own fields);
     - `Buffer.prototype` is `ref` (it would come back as `Uint8Array`);
     - functions, promises, weak collections, module namespaces and any other prototype are `ref`.
   - It recurses into array elements, own enumerable data properties, and Map/Set entries. Accessor
     properties are skipped; serialize will invoke them (known limit).
   - The estimate adds `byteLength` for buffers and views, `2 × length` for strings, and
     `WALK_ENTRY_BYTES = 16` per property or entry. As soon as it passes `limits.binding` the walk stops:
     `ref`, reason `too-large`, with no serialize (M1). If it passes the checkpoint's remaining single budget:
     `ref`, reason `over-total`.
3. `bytes = serialize(v, {binaryType:"nodebuffer"})` in try/catch. A throw → `ref`, reason `not-cloneable`,
   with the message recorded (BUNK-006; the probes show a nested throwing getter and a detached ArrayBuffer do
   this). The real size is checked again against the same two limits.
4. `copy` with `hash = hash(bytes).toString(16) + ":" + bytes.length`.

The runtime keeps two tables per checkpoint id, both pruned by the host's `keep` list:
- `refTables[id]: Map<name, descriptor>` for `ref` bindings. These are live references and they pin memory,
  including `too-large` values, until evicted; that is a known limit.
- `hashTables[id]: Map<name, hash>` for `copy` bindings. No live value is kept (M1).

### 2.3 Wire format (runtime/frames.mjs, shared)

`FrameReader(expectsBinary: (msg) => number | null)` takes `Buffer` chunks. It scans each byte for `\n` only
once, never rescanning. `binary` is honoured only when `expectsBinary` returns a length (H4):
- **Host side:** a length only for `{kind:"reply", id}` where `id` is a pending request whose op is in
  `BINARY_REPLY_OPS` and the line's `binary` is a non-negative safe integer. Otherwise `binary` is ignored and
  the line is treated as a plain message.
- **Runtime side:** every frame on fd 3 comes from the host, which is trusted, so `binary` is honoured on
  `restore` and `callReply`.

`encodeFrame(obj, binary?)` produces the bytes to write.

`startChannel` gives the private writer to bootstrap, so cells no longer get a raw channel writer.
`globalThis.__cdpk_send` stays for compatibility (#122), with these rules (H4, re-review L6):
- It parses the payload and keeps only `kind: "iopub" | "input_request"`. It deletes any `barrier` and
  `binary` fields.
- It re-sends through bootstrap's `send()`, so bootstrap always stamps the barrier.
- It logs and drops anything else.

This is hygiene, not a boundary: a cell can still `fs.writeSync(3, …)`. Cells are trusted code.

Base64 inside JSON was rejected: it is 1.33× the bytes, adds an encode and decode, and fails past the
~512 Mi-char string limit. Raw frames cost B bytes and one `Buffer.concat`.

| Direction | Line | Binary |
|---|---|---|
| host → rt | `{"id":1,"op":"hello","nonce":"<hex>"}` (first request after `ready`; M2) | — |
| host → rt | `{"id":7,"op":"checkpoint","ckpt":42,"base":41,"count":12,"phase":"pre","keep":[40,41],"limits":{…}}` | — |
| rt → host | `{"kind":"ckptStart","id":7}`. Written synchronously by the private writer as the op's first statement, before the walk; handled on read, not barrier-gated (BUNK-042) | — |
| rt → host | `{"kind":"reply","id":7,"bindings":[{"name":"a","kind":"copy","hash":"9f..:87","bytes":87,"blob":[0,87]},{"name":"f","kind":"ref","reason":"function","changed":false}],"binary":87}` | the new blobs; `blob` is `null` when the hash is in `hashTables[base]` (L4) |
| host → rt | `{"id":9,"op":"restore","copies":[{"name":"a","blob":[0,87]}],"refs":[],"ckpt":42,"skip":[],"binary":87}` | blobs |
| rt → host | `{"kind":"call","call":3,"op":"rollback","to":7,"keep":["done"],"skip":["r"]}` / `"op":"list"` | — |
| host → rt | `{"op":"callReply","call":3,"ok":true,"payload":{…restore shape…},"binary":N}` / `{"op":"callReply","call":3,"ok":false,"message":"…"}` | blobs |
| rt → host | `{"kind":"stream","barrier":N,"name":"stdout","text":"…"}` | — |
| rt → host | `{"kind":"late","barrier":N,"cell":5,"name":"stderr","text":"…"}` | — |

Dedup is against an acknowledged checkpoint (L4). `base` is the id of the newest checkpoint the host stored
**from this runtime**. If the host failed to store the previous one, `base` names an older id. The runtime
leaves out a blob only when its hash is in `hashTables[base]`, and the host never evicts `base` while it is the
newest checkpoint. In a new runtime `base` is `null`, so every blob is sent.

### 2.4 Pre-cell checkpoint (BUNK-001, 004, 042)

In `src/kernel-core.ts` `#execute`, after `#targetForCell()` and only for cells with an execution count
(BUNK-001):

```ts
this.#phase = "pre-checkpoint";              // #interrupt sets #interruptedBeforeRun, then forwards (5.2)
this.#interruptedBeforeRun = false;
notices.push(...(await target.beforeCell?.(info) ?? []));   // may reject: Interrupted / RuntimeExited
this.#phase = "eval";
if (this.#interruptedBeforeRun) { error = interruptedError(); evaluated = false; /* no eval sent */ }
```

`BunTarget.beforeCell` does nothing without a store (BUNK-008). Otherwise it sends `checkpoint` with phase
`pre` and **awaits the full framed reply**, then calls `store.add`, then returns. So the deep copies are in the
host before the cell's code is sent (BUNK-004).

If an interrupt was deferred (5.2), the pre checkpoint is still stored, because it is a valid snapshot. If
the BUNK-042 escalation killed the runtime, the request rejects, and `#execute` completes the cell as
`Interrupted`, because the kill's reason is `interrupt`.

If the op fails as a whole for any other reason, the host logs it and returns the notice `[cdp-kernel] no
checkpoint before cell [N]: <message>`. The cell still runs.

### 2.5 Store and bounds (src/checkpoints.ts; BUNK-005, 009, 016, 041, 043)

```ts
type Binding = { kind: "copy" | "ref"; hash?: string; bytes: number; reason?: string; lastAssignedBy: number | null };
type Checkpoint = { id: number; count: number; phase: "pre" | "post"; runtime: number; bindings: Map<string, Binding>; unrestorable?: string };
class CheckpointStore {
  constructor(limits = { keep: CHECKPOINT_KEEP, total: CHECKPOINT_TOTAL_MAX_BYTES });
  add(cp: Checkpoint, blobs: Map<string, Buffer>, ranBetween: number | null): void;  // then evict()
  setStatus(count: number, status: "ok" | "error" | "died"): void;
  latestFailedPre(): Checkpoint | undefined; pre(count: number): Checkpoint | undefined;
  newest(): Checkpoint | undefined; newestFrom(runtime: number): Checkpoint | undefined;
  markUnrestorable(id: number, why: string): void;                                    // BUNK-041
  statusOf(count: number): "ok" | "error" | "died" | undefined;                        // BUNK-043
  keptIds(): number[]; keptCounts(): number[]; list(): CheckpointSummary[]; blob(h: string): Buffer | undefined;
  totalBytes(): number; clear(): void;
}
```

`evict()` drops the oldest checkpoint not in the protected set while `count > keep || totalBytes() > total`.
Blobs are refcounted. The protected set is:
- the newest checkpoint;
- the newest pre-cell checkpoint;
- the pre-cell checkpoint of the most recent failed cell (H1);
- the newest checkpoint from the current runtime (the dedup `base`).

The runtime caps each checkpoint at `CHECKPOINT_SINGLE_MAX_BYTES` (total / 4). The protected set has at most
four members, so it always fits inside the total, and BUNK-005 holds outright (S10 adopted).

`lastAssignedBy` (L6, re-review L7): `ranBetween` is the `executionCount` of the last `evaluate` the target
ran **since the previous checkpoint**. It is `null` when that evaluate was silent, or when no evaluate ran
since the previous checkpoint, because then a timer made the change. `BunTarget` tracks
`#lastEvaluateSinceCheckpoint` and resets it at each checkpoint. A binding new or changed in checkpoint C relative to the previous checkpoint P
(different hash, or `changed:true` for a `ref`) gets `ranBetween`; any other binding inherits P's value. In
the notice, `cell: null` reads "a silent request or a timer".

Ownership: `src/kernel.ts` creates one store per kernel process (Bun with checkpoints on) and passes it to
every `BunTarget.launch(events, { checkpoints: store })`. BUNK-009 is met because a restart is a new process.
The `shutdown_request` handler also calls `this.#host.discardCheckpoints?.()`, which runs `store.clear()`.

### 2.6 Post-cell checkpoint, failure notice (BUNK-002, 010, 011, 042, 043)

`#execute` calls `target.afterCell?.(info, status)` after `flush()` and before publishing the error and reply.
It does so whenever the target is alive, the cell has a count, **and the cell was evaluated**, for **both**
statuses (BUNK-002). A cell interrupted before it ran (2.4) skips `afterCell` entirely: no `setStatus`, no
post checkpoint, no notice. It is not a failed cell for rollback (BUNK-042, re-review M2). `#phase` is
`"post-checkpoint"` around the call.

`BunTarget.afterCell`:
1. `store.setStatus(count, status)`. Bindings are left as the cell left them (BUNK-010).
2. Take the post checkpoint as in 2.4. If the checkpoint was interrupted (5.2, deferred) when the reply
   arrives, the reply is dropped and the post checkpoint is recorded as not taken (BUNK-042). The cell keeps
   its status. If the escalation killed the runtime, `afterCell` rejects. `#execute` keeps the cell's status
   for that rejection too, as in BUNK-043.
3. If `status === "error"`, return the BUNK-011 notice. `#execute` publishes it on stderr after `error` and
   before `execute_reply`:
   - **Both pre(N) and post(N) are stored:** compute `added`/`removed`/`changed` host-side from post vs pre
     (copy hashes, plus the runtime's `changed` flag for refs; no diff op, M8):
     ```
     [cdp-kernel] cell [7] failed. Added: tmp. Changed since before it ran: done, cfg.
     Run `await jupyter.rollback()` to restore the bindings from before cell [7] (the outside world is not rolled back).
     ```
     metadata `{cdp_kernel: {checkpoint: {count: 7, added, changed, removed, rollback: "await jupyter.rollback()"}}}`.
   - **pre(N) stored, post(N) not** (dropped, interrupted, or the op failed). Fallback (re-review M6):
     ```
     [cdp-kernel] cell [7] failed; its bindings could not be compared with the checkpoint from before it.
     Run `await jupyter.rollback()` to restore the bindings from before cell [7] (the outside world is not rolled back).
     ```
     metadata `{cdp_kernel: {checkpoint: {count: 7, compared: false, rollback: "await jupyter.rollback()"}}}`.
   - **No pre(N)** (the pre op failed):
     ```
     [cdp-kernel] cell [7] failed; there is no checkpoint from before it, so `await jupyter.rollback()` cannot restore it.
     ```
     metadata `{cdp_kernel: {checkpoint: {count: 7, available: false}}}`.

BUNK-043, death during the post checkpoint of an `ok` cell:
- `afterCell` rejects with `RuntimeExited`. `#execute` keeps `error === null` and replies `ok`.
- The store already holds `status ok` for N, and its newest checkpoint is pre(N).
- The restore notice (3.3) then reads `from.phase === "pre"` with `cellStatus === "ok"` and adds: "cell [N]
  completed, but its post-cell checkpoint was not complete, so the state is from before cell [N]".
- For an `error` cell the reply stays `error`.

### 2.7 Rollback and listing (BUNK-008, 012..017)

Changes to `runtime/display.mjs`, with types in `display.d.mts`:
- **`rollback(options?)`** is `async` and returns `Promise<RollbackReport>`. It throws
  `"checkpoints are only available on the Bun runtime"` when `host.checkpointCall` is undefined.
- **`checkpoints()`** returns `Promise<CheckpointInfo[]>` (S11 adopted: `await jupyter.checkpoints()`).
- **Types:** `RollbackReport = { from: {count, phase:"pre"}, restored, removed, referenceOnly, kept, lost:
  string[] }` and `CheckpointInfo = { count, phase, failed, names, referenceOnly, bytes }`.

Bootstrap's `checkpointCall(op, opts)` (Bun) works as follows (L7):
- It requires `cellContext.getStore() === activeToken`, with a non-null `executionCount` (re-review L4).
  Otherwise it throws "jupyter.rollback() can only be called from a running cell". Being "set" is not
  enough: an earlier cell's timer or a comm handler running during cell N must not roll back with N's skip
  list.
- It sends `{kind:"call", call, op, to, keep, skip: token.names}` with the private writer.
- It awaits the matching `callReply`. The runtime channel reader resolves the `pendingCalls` entry.

Host, in `BunTarget.#readChannel`: `kind:"call"` is handled at once, not barrier-gated, and never reaches
kernel-core. The reply depends on the state:
- **No store:** `ok:false`, "checkpoints are off: the kernel was started with --no-checkpoints" (BUNK-008).
- **`to`:** `store.pre(to)`. If it is missing: `ok:false`, "no checkpoint before cell [7]; kept: pre-cell
  checkpoints of cells [9], [10]" (BUNK-013).
- **Otherwise:** `store.latestFailedPre()`. If it is missing: `ok:false`, "no failed cell has a kept
  checkpoint" (BUNK-015).
- **On success:** `{ok:true, payload:{ckpt, copies, refs}}` plus the blobs.
- **`list`:** `store.list()` (BUNK-016).

`applyRestore(payload, bin, {keep, skip, atomic})` is shared by rollback and the restore after a death.
1. Plan. `skip` is the hoisted names of the current cell (H2) plus `keep` (BUNK-014). Then:
   - removals: current user bindings absent from the checkpoint and not skipped. A replaced builtin is put
     back to its **baseline descriptor** (L6);
   - copies: `deserialize` each blob into a fresh value (BUNK-012);
   - refs: descriptors from `refTables[ckpt]`. A missing entry is `lost`.
2. Validate. Every target property must be absent, configurable, or already `Object.is`-equal to the planned
   value. A `deserialize` throw fails that name.
3. What happens to failures depends on the mode:
   - **`atomic: true` (rollback, H3):** any failure throws an `Error` that lists the names, **having changed
     nothing**.
   - **`atomic: false` (restore after death, BUNK-019/020 per binding, re-review M1c):** each failed name goes
     to `lost` with its reason, and the rest are applied. A fresh runtime has no user bindings, so only
     `deserialize` can fail there.
4. Apply with `defineProperty(…, configurable: true)` and `delete`. Return the report.

Where `skip` comes from (H2, re-review L3):
- `hoistForEval` **always** ends line 1 of the eval script with `/*cdpk:names=[…]*/`, with `[]` when the cell
  declares nothing.
- The evaluator reads it only from the **first line**, with a regex anchored to the line's end, into
  `token.names`. So a string inside the cell that contains the tag cannot be picked up.
- A missing or malformed tag gives `names = []` and is logged; it never fails the eval op.
- Names are identifiers, so the JSON cannot contain `*/`. The tag adds no newline, so cell lines and tracebacks
  are unchanged.
- workerd ignores the comment, and its shim guards for a missing `cellContext`.
- `test/transform.test.ts` keeps `EVAL_NAMES_TAG` and the evaluator's regex in step.
- An initializer-less `var x;` is in the list, so rollback leaves `x` at its post-failure value. Excluding it
  would let rollback delete `x`, and a later `x = …` in the same strict-mode cell would throw. The docs state
  this: names the current cell declares are never touched.

BUNK-017 needs no extra mechanism: hoistForEval turns `const`/`let`/`class` into `var` plus an assignment, and
every restored binding is configurable.

### 2.8 `--no-checkpoints` (BUNK-008)

- `src/main.ts`: add the `"no-checkpoints"` boolean to parseArgs, USAGE and the header comment.
- `install(...)`: gains a `checkpoints` parameter; when false it adds `--no-checkpoints` to the kernelspec
  argv and records `metadata.checkpoints`.
- `new Kernel(…, {checkpoints})`.
- `src/kernel.ts`: the `checkpoints` option defaults to true; the store is created for Bun only.
- `BunTarget`: with no store, `beforeCell`/`afterCell` send nothing, and `call` answers with the "off" error.

---

## 3. Recovery after runtime death (BUNK-018..023, 041, 043)

### 3.1 Process group (BUNK-023)

`launch` uses `spawn(..., {detached: true})` (probe P4). This means setsid: no controlling tty, and daemons die
with the group. Both are known limits in the spec and docs (M5).

`#killGroup(sig = "SIGKILL")` calls `process.kill(-pid, sig)`, ignoring `ESRCH` and logging any other error. It
is used by `kill()`, by the interrupt fallback, in `#exited`, and as the `killOnExit` cleanup.

`src/children.ts`: the reaper protocol gains `g<pgid>` (kill `-9 -- -<pgid>` at the end) and `-g<pgid>` to
forget it. `BunTarget` sends `-g` right after the exit-time `#killGroup` (L5), because the pgid can be reused
in a long session.

### 3.2 Exit handling: drain, never wedge (BUNK-018, 022; C1)

`#exited(code, signal)` runs on the child's `exit`:
1. Set `#exitedOnce = true`, store `#exitError = new RuntimeExited(...)`, and **freeze** both `reason =
   this.#stopReason` and `note = this.#stopNote` (H6c, re-review L2).
   - Requests made from now on, including a cell submitted during the drain, reject with `#exitError`
     (re-review L8).
   - `interrupt()` returns at once while `#exitedOnce` is set. It also re-checks after the ping race, so an
     interrupt that began before the exit sets nothing and kills nothing.
2. `#killGroup()` (BUNK-023), then tell the reaper `-g<pgid>`.
3. Await `race([allEnded(stdout, stderr, channel), delay(EXIT_DRAIN_MAX_MS)])`. If the cap fires, log it.
4. **Release the gates before awaiting anything else (C1):**
   - `stdoutDemux.close()` and `stderrDemux.close()` set `#closed`, so no new gate wait starts, and push the
     remaining text and a `MAX_SAFE_INTEGER` barrier.
   - Then `this.#gates.openAll()`, which also becomes permanent: `Gates` gains `#allOpen`, and `wait()`
     resolves at once after it. A pump paused on a gated marker whose fd-3 message never arrived (the runtime
     died between the marker and the message) is released.
   - `close()` returns a promise that resolves when the pump has emitted every queued item.
5. Await `race([Promise.all([#messages, stdoutClosed, stderrClosed]), delay(EXIT_DRAIN_MAX_MS)])`. If the cap
   fires, log it. Every byte written before death is now published (BUNK-022).
   - If a cap fired, because an escaped daemon held a pipe open, pre-death bytes read afterwards are still
     emitted, since a closed demux still emits text, but after the reply. That trades order for liveness and
     loses nothing. It is documented in known-gaps (re-review L8).
6. `events.exit(code, note, reason, signal)`.
7. `#abandonPending()` rejects with `new RuntimeExited("bun", code, signal)`, or with `Abandoned`
   (`Interrupted`) when `reason === "interrupt"` (BUNK-018).

`#interruptible` lets `RuntimeExited` through. A request after exit rejects with the stored `RuntimeExited`.

`#execute` maps `RuntimeExited` to `{ename: RUNTIME_EXITED_ENAME, evalue: err.message}`. The exception is a
`RuntimeExited` from `afterCell` on an `ok` cell, which stays `ok` (BUNK-043, 2.6).

### 3.3 Restore on the next runtime (BUNK-019, 020, 021, 041, 043)

`BunTarget.launch`, after `ready` and `hello`:
1. Choose the source `src = store?.newest()` (BUNK-019, 020). If it is marked unrestorable, there is no source
   and the report says so (BUNK-041).
   - Died during cell N: newest is pre(N), because no post was taken.
   - Died idle: newest is post(last cell), which holds a failed cell's partial progress (M8).
   - Died during an ok cell's post: newest is pre(N) (BUNK-043).
2. Send `restore` with `src`'s copies (`atomic:false`) and await `{restored, lost}` within
   `RESTORE_TIMEOUT_MS`, using the `withStartTimeout` pattern (re-review M1b). A binding whose blob fails to
   deserialize is `lost` with its reason, and the others are restored (BUNK-019/020).
3. The runtime itself failed if it exits during the restore, the restore times out, or the reply is a
   whole-op `failure` (H5, BUNK-041). Then:
   - `store.markUnrestorable(src.id, why)`;
   - `#killGroup()` and wait for exit;
   - launch **one** fresh runtime with no restore. If that fails too, it is an ordinary launch failure;
   - set `restored = {from, restored: [], lost: every name of src, failure: why}`.

   The restore attempt runs with a **private events sink** (re-review M1a), `restoreEvents`, which forwards
   `stream` and `late` (so a crash message is still shown) but swallows `exit`. The failed attempt's exit
   therefore publishes no second exit note, sends no repeated `comm_close`, and leaves kernel-core's
   `#resetPending.reason` (the original death reason) untouched. Only the runtime that `launch` finally
   returns is wired to the kernel's real `events`.
4. Otherwise set `restored = {from:{count, phase, cellStatus: store.statusOf(count)}, restored, lost: src's
   ref names + per-binding failures, each with lastAssignedBy}`.

In `src/kernel-core.ts`:
- The `exit` handler sets `#resetPending = {reason}` only when not shutting down **and** the exiting target
  has `restoresState === true` (captured before `#target` is nulled; re-review L5). node and deno never set
  it, so they get no extra `state_reset` message.
- For such a target the immediate exit note carries metadata `{cdp_kernel: {runtime_exited: true, reason}}`,
  **without** `state_reset`, so each death yields one `state_reset` message (L6). Other targets keep today's
  note.
- In `#execute`, for the first **non-silent** cell after a relaunch (M6), after the late-output replay and
  before `beforeCell`, publish the notice on stderr under that cell's parent and clear `#resetPending`. Silent
  requests leave it pending (BUNK-021):

```
[cdp-kernel] bun stopped (interrupt); restored 12 bindings from before cell [7]: a, cfg, done, …
Lost (re-run the cell that made them): client (cell [2]), helpers (cell [3])
```

with metadata `{cdp_kernel: {state_reset: true, reason, runtime: "bun", restored, lost: [{name, cell}],
from, failure?}}`. The BUNK-043 sentence and the BUNK-041 `failure` line are added when they apply. With
checkpoints off, `restored` and `lost` are `[]` and the text says that state was reset.

---

## 4. Output integrity and errors

### 4.1 Losses and fixes

| # | Today | Fix | BUNK |
|---|---|---|---|
| O1 | Separate pipes lose the order between stdout and stderr | JS writes become fd-3 `stream` messages | 025 |
| O2 | A marker-shaped string wedges a pipe (R-M-5) | nonce markers | 027 |
| O3 | `exit` fires before the pipes drain (R-M-4) | 3.2 | 022 |
| O4 | Output after the reply is misattributed (R-H-5) | ALS + hold buffer (5.3) | 026, 031, 038 |
| O5 | An abandoned cell's rejection is swallowed (R-H-1) | `late` report (5.3) | 038 |
| O6 | The fd-3 reader is O(n²) | FrameReader | 028 |
| O7 | Awaited native writers | already ordered (P3); tests only | 024 |
| O8 | Kill between a gated marker and its message wedges the kernel (C1) | 3.2 step 4 | 022 |

### 4.2 JS writes over fd 3 (BUNK-024, 025, 028)

In bootstrap `syncBunOutput()`, `process.stdout/stderr.write` call `emitStream(name, chunk, encoding)`:
- Decode with a per-stream `TextDecoder` (`{stream:true}`). The decoder is **flushed** (`decode()`) at every
  `barrier` op and when a cell's eval settles, so a trailing partial sequence is not carried into another
  cell. It is emitted as U+FFFD (L3). BUNK-028's "byte-identical" holds for valid UTF-8; the docs say so.
- Before the channel exists: `writeAll(fd)`.
- If the ALS token is not active: `late` (5.3). **This branch arrives in P1b.** P1a ships only the plain
  `stream` path (re-review M4).
- Otherwise: `send({kind:"stream", name, text})`, which is barrier-gated and synchronous.

`writeOut`/`writeErr` on Bun are `writeAll(1|2, …)` directly. `BunTarget.#deliver` turns `stream` into
`events.stream`.

### 4.3 Nonce markers (BUNK-027; M2, M3)

- The host generates `randomBytes(MARKER_NONCE_BYTES).toString("hex")` and sends it in `hello`, the first
  request after `ready`, over fd 3, which children do not inherit (P6). There is no environment variable.
- `launch` awaits the hello reply before returning.
- Bootstrap's `send()` **queues** payloads, without writing any marker, until `hello` sets the nonce. The
  hello handler then sends the queue in order, with nonce markers (re-review L1). This covers output in the
  `ready` → `hello` window, for example from a bunfig `preload` timer, a warning or an early unhandled
  rejection.
- `PipeDemux` gains `options.nonce`. `MARKER_RE`, `MAX_MARKER_LEN` and `isPartialMarker` become
  per-instance, matching `\x1b[cdpk:<nonce>:<n>(m?)]\x1b`. Without a nonce, node and deno behave as today.
- The runtime's `barrier()` uses the nonce from `hello`.

### 4.4 Errors (BUNK-029..036)

- **BUNK-029:** tests first; fix `describeError` only if a value fails.
- **BUNK-030:**
  - The evaluator's `eval` creates `token = {cell, executionCount, names}`, sets `activeToken`, and runs
    `cellContext.run(token, () => indirectEval(code))` raced with `cellFailure`.
  - In bootstrap's handlers, the running cell fails on either of:
    - an `uncaughtException` whose store is the active token;
    - any unhandled rejection, or a store-less exception, while a cell is active (spec S3).
  - `cellContext` is an `AsyncLocalStorage` passed in through the shim.
- **BUNK-031:** a store that is not active, or any error while idle, is sent as `late` (stderr) for
  `store?.cell ?? lastCell`. The process stays alive.
- **BUNK-032:** in `#evaluateCell`, fall back to the code as written only on a `CellSyntaxError` from
  transforming the wrapped form, or when `exceptionDetails.syntax === true`. The evaluator sets that flag only
  when the indirect eval throws `SyntaxError` synchronously. Otherwise return the wrapped result.
- **BUNK-033:** `display.mjs` `broadcastResult(n, r, {reportError = true})` returns `{error}`. The Bun
  evaluator passes `reportError:false`, and `#execute` turns the returned error into the cell's single error.
- **BUNK-034:**
  - `#readShell` stamps `seq = ++#shellReceived`.
  - On failure: `#abortThrough = #shellReceived + channels.shellQueued()`, plus today's marking.
  - Later main-shell `execute_request`s with `seq <= #abortThrough` are aborted.
- **BUNK-035 (M4):** `runtime/primordials.mjs` captures, at load time, every intrinsic used on the reply,
  output, checkpoint, restore and input paths:
  - `Object.{getOwnPropertyNames, getOwnPropertyDescriptor, defineProperty, getPrototypeOf, is, keys,
    hasOwn}`, `Reflect.ownKeys`;
  - `Map`, `Set`, `WeakMap`, `Array.isArray`, `String`, `Number`, `Error`, `SyntaxError`, `Symbol`;
  - `JSON.parse`/`stringify`, `Promise`;
  - `TextDecoder`, `TextEncoder`, `Uint8Array`, `Int32Array`, `SharedArrayBuffer`, `Atomics.wait`, `Buffer`;
  - `process` (as `proc`), `nextTick`, `exit`, `env`, `eval` (as `indirectEval`).

  These modules import it: `bun-channel.mjs`, `frames.mjs`, `checkpoint.mjs`, **`display.mjs`**
  (`broadcastResult`, `formatJson`, `rollback`/`checkpoints`; 33 bare uses today) and **`introspect.mjs`**
  (`format`/`inspect`) (re-review M4), plus bootstrap's `send`, `barrier`, `emitStream`, `syncBunOutput`,
  `readLine`, `readExactly`, `checkpointCall` and the uncaught handlers. `evaluator.mjs` receives it through
  the shim and keeps no imports. display.mjs and introspect.mjs also load on node, deno and workerd.
  primordials.mjs uses only standard globals, with `process`/`Buffer` read defensively, so it loads
  everywhere.

  `test/primordials.test.ts` parses all these runtime modules with acorn (already a dependency), walks their
  free identifiers, and fails on any bare reference to a captured name outside primordials.mjs.
- **BUNK-036:**
  - `child.stdin.on("error")` increments `#stdinErrors` and logs.
  - `#writeStdin` checks `writable && !destroyed` before writing, and discards otherwise.
  - `diagnose()` reports `stdinErrors`.

---

## 5. Interrupt and late output (BUNK-026, 037..039, 042)

### 5.1 Descendant SIGINT (BUNK-037; M5, L8)

`children.ts` provides `descendantPids(root)`, which runs `ps -A -o pid=,ppid=` asynchronously, and the pure
`descendantsFrom(table, root)`, a BFS that excludes `root`. If `ps` fails it is logged and `[]` is returned.

The pid can be reused between `ps` and `kill`. That window is accepted and documented: `kill` runs right after
`ps` returns. Re-checking the ppid cannot close it.

`BunTarget.interrupt()`:
1. If `#exitedOnce`, return.
2. If a checkpoint is in flight, run the BUNK-042 state machine (5.2) instead of the steps below.
3. **Only if a cell is running** (`#cells > 0`), SIGINT each descendant that was not in the snapshot taken when the runtime was last idle (ready, or the previous cell's end; `interruptTargets`), never bun itself or an earlier cell's children (a port-forward). `evaluate` awaits that snapshot before dispatching, so the cell's own children are never in it. If the snapshot failed it is logged and every descendant is signalled.
4. Race the ping against `INTERRUPT_GRACE_MS`. Re-check `#exitedOnce` after the race (re-review L2).
5. If it answered: abandon the request and send `abort`. Otherwise kill as in 5.2 "busy".

### 5.2 Busy cell (BUNK-039), awaiting cell (BUNK-038), checkpoint in progress (BUNK-042)

**kernel-core `#interrupt()`.** When `#phase` is `"pre-checkpoint"` it sets `#interruptedBeforeRun = true`.
In both checkpoint phases it then forwards to `target.interrupt()` as usual, and nothing is held back in
kernel-core.

**BunTarget's checkpoint-interrupt state machine** (re-review H-1, BUNK-042). `#ckpt` is
`{ id, started: boolean, interrupted: boolean, escalation?: Timer } | null`. It is set when a `checkpoint`
request is written. `started` becomes true when `ckptStart` for that id is read. It is cleared when the reply
arrives or the request rejects.
- **Before `ckptStart`:** the runtime has not begun the checkpoint. It may be busy with an earlier cell's
  un-awaited CPU work, with the request unread. The interrupt is **ordinary**: the 5.1 steps 3-5 run with the
  ping race. A busy runtime is killed with reason `interrupt` (BUNK-039), and the pending checkpoint request
  rejects.
- **After `ckptStart`, first interrupt:** set `#ckpt.interrupted = true` and start
  `escalation = setTimeout(stop, INTERRUPT_GRACE_MS)`. Do not ping, signal or kill. When the reply arrives in
  time, clear the timer. Then:
  - pre: the checkpoint is stored, and kernel-core skips the eval (2.4);
  - post: the reply is dropped and the post checkpoint is recorded as not taken (2.6).
- **After `ckptStart`, a second interrupt, or the escalation timer fires:** `stop()` sets
  `#stopReason = "interrupt"` and the new `RESTART_NOTE`, then calls `#killGroup()`. Recovery follows
  BUNK-039 (3.2, 3.3). This kill is not "because of the checkpoint", because the user insisted or the runtime
  stayed busy, so the spec allows it. It also covers a getter that serialize invokes and that blocks
  forever.
- The escalation timer is host liveness logic, not something a test measures. Tests inject `interruptGraceMs`
  through an internal `BunTarget.launch` option (same pattern as the existing `startTimeoutMs`) to make each
  path deterministic. See 7 (BUNK-042).

**Busy cell:** no ping answer within the grace period. `#stopReason = "interrupt"` and the new
`RESTART_NOTE`, both frozen at exit (H6c, L2), then `#killGroup()`. Then 3.2 and 3.3 run with reason
`interrupt`.

Awaiting cell: the reply has ename `INTERRUPT_ENAME`. `abort` clears `activeToken`, so later writes and the
cell's eventual rejection become `late`.

### 5.3 Late output (BUNK-026, 031, 038)

**Runtime:**
- `activeToken` is set while `eval` runs and cleared when it settles or on `abort`.
- `emitStream` and the uncaught handlers send `late` when the store's token is not active.
- An abandoned eval's rejection is sent as `late` stderr: `Uncaught (in interrupted cell): …`.

**Host:**
- `src/late-output.ts` holds `LateOutput`: `add(seq, executionCount, name, text)` and `take()`, capped at
  `LATE_OUTPUT_MAX_BYTES` (UTF-8) with a `dropped` count.
- `src/kernel-core.ts` keeps `#cellParents` (bounded by `LATE_PARENTS_KEEP`). `events.late` publishes under
  the writer cell's parent and calls `add`.
- For a `holdsLateOutput` target, pipe output while `!#cellRunning` is published under the last parent and
  also passed to `add`.
- The next **non-silent** cell publishes `take()` after `execute_input`, with the header
  `[cdp-kernel] output from cell [K] after it finished:` and, when `dropped > 0`, the line
  `[cdp-kernel] <n> more bytes of late output were dropped (limit 1 MiB)`.

---

## 6. Supply chain (BUNK-040)

`bunLaunchCommand` returns `[BUN_NO_INSTALL_FLAG, bootstrap]`. `npm:` and `jsr:` imports are unaffected:
they go through an explicit, lockfile-checked `bun add --exact` (`node-hooks.mjs:85`), in a separate process.

---

## 7. Per-id map: files and tests

"T:" marks node:test. E2E tests are in `test/e2e_robust/`. Every test names its ids in its test name (TS) or
the first line of its docstring (Python). A test marked † fails without the behaviour (M10). The rest are
black-box confirmations, and each says which test is the discriminating one.

| Id | Files | Tests |
|---|---|---|
| BUNK-001 | kernel-core `#execute`; bun-target `beforeCell`; checkpoint.mjs; evaluator `checkpoint` op | e2e `test_precell_checkpoint_taken_before_code`; T† `bun-checkpoint.test.ts` "BUNK-001 BUNK-004: checkpoint reply precedes eval request" (recorded channel order) |
| BUNK-002 | bun-target `afterCell` | e2e† `test_postcell_checkpoint_ok_and_error` (both statuses list `post`) |
| BUNK-003 | checkpoint.mjs `walk`/`classify` | e2e† `test_too_large_binding_is_reference_only` (65 MiB `Uint8Array`); T† `checkpointer.test.ts` "BUNK-003: class instance, Error subclass, Buffer, function → ref; Map/Date/plain → copy" |
| BUNK-004 | bun-target awaits the framed reply | T† as 001; e2e `test_copy_survives_kill_during_cell` |
| BUNK-005 | checkpoints.ts `evict`; checkpoint.mjs single budget | T† `checkpoint-store.test.ts` "BUNK-005: keep/bytes/protected set incl. failed pre"; e2e† `test_rollback_after_fail_then_ok_cell` (H1: fail → ok → `await jupyter.rollback()` works) |
| BUNK-006 | checkpoint.mjs try/catch | T† `checkpointer.test.ts` "BUNK-006: serialize throw → ref" (stub serializer); e2e† `test_uncloneable_binding_cell_runs` (nested throwing getter; detached ArrayBuffer: both listed reference-only, the cell's result unchanged) |
| BUNK-007 | checkpoint.mjs descriptor reads, `isProxy` first | T† `checkpointer.test.ts` "BUNK-007: no top-level getter or nested proxy trap runs; bindings `Object.is`-identical after" |
| BUNK-008 | main.ts, kernel.ts, bun-target | T† `kernelspec.test.ts` "BUNK-008: install --no-checkpoints writes the flag"; e2e† `test_no_checkpoints_flag` |
| BUNK-009 | kernel-core shutdown; kernel.ts | T† `discard-checkpoints.test.ts` "BUNK-009: shutdown restart calls discardCheckpoints" (FakeChannels); e2e `test_restart_discards_checkpoints` (black-box; passes trivially since a restart is a new process) |
| BUNK-010 | bun-target `afterCell` | e2e† `test_failed_cell_leaves_bindings` |
| BUNK-011 | bun-target notice (post vs pre, or fallback texts); kernel-core publish | e2e† `test_failure_notice_before_reply`; T† `bun-checkpoint.test.ts` "BUNK-011: fallback notice when post not taken / pre missing" (re-review M6; the post is dropped through the BUNK-042 deferral, the pre through an injected failing `checkpoint` op) |
| BUNK-012 | display.mjs, bootstrap `checkpointCall`, checkpoint.mjs `applyRestore`, bun-target `call` | e2e† `test_rollback_restores_four_ways`; e2e† `test_rollback_keeps_current_cell_names` (H2 scenario: `await jupyter.rollback(); const result = 2` with `result` absent from the target checkpoint) |
| BUNK-013 | bun-target lookup; `applyRestore` validation | e2e† `test_rollback_to_count`, `test_rollback_to_evicted_throws_and_changes_nothing`; T† `checkpointer.test.ts` "BUNK-013: non-configurable conflict → throws, nothing changed" (H3) |
| BUNK-014 | `applyRestore` skip | e2e† `test_rollback_keep_names` |
| BUNK-015 | bun-target; bootstrap `checkpointCall` token check | e2e† `test_rollback_without_failed_cell_throws`; e2e† `test_rollback_from_timer_or_earlier_cell_throws` (an earlier cell's timer, gated on a marker file, calls `jupyter.rollback()` while cell N awaits a second marker: it rejects and nothing changes; re-review L4, L7) |
| BUNK-016 | store `list`; display.mjs | e2e† `test_checkpoints_listing_fields`; T† store unit |
| BUNK-017 | transform; configurable defines | e2e† `test_rerun_after_rollback_redeclares` |
| BUNK-018 | target-api `RuntimeExited`; bun-target `#exited`; kernel-core | e2e† `test_runtime_exit_reply` (`process.exit(3)` → "code 3"; external SIGKILL → "SIGKILL"); T† `bun-target.test.ts` "BUNK-018: interrupt during exit drain still RuntimeExited" (H6c) |
| BUNK-019 | bun-target restore; `applyRestore` `atomic:false` | e2e† `test_restore_after_death_mid_cell`; T† `checkpointer.test.ts` "BUNK-019 BUNK-020: per-binding restore, one bad blob lost, the rest restored" (re-review M1c) |
| BUNK-020 | same | e2e† `test_restore_after_death_idle` (a timer gated on a marker file exits; failed-cell partial progress is restored from post, M8); T† as 019 |
| BUNK-021 | kernel-core `#resetPending` (gated on `restoresState`); store `lastAssignedBy` | e2e† `test_restore_notice_lists_restored_and_lost`, `test_restore_notice_waits_for_non_silent_cell` (M6); T† store "BUNK-021 lastAssignedBy: silent → null, timer-only change → null" (L7); T† `state-reset.test.ts` "BUNK-021: node target death adds no restore notice" (re-review L5) |
| BUNK-022 | bun-target drain; PipeDemux `close()`; Gates `#allOpen` | e2e† `test_output_before_death_precedes_reply` (`console.log`, `await Bun.write(Bun.stdout)`, `printf` in an inherited child, then `process.exit`); T† `pipe-demux.test.ts` "BUNK-022: gated marker without message, close() resolves"; T† `bun-target.test.ts` "BUNK-022: fake runtime writes a gated marker, never the fd-3 message, and exits → `events.exit` fires and pending requests reject `RuntimeExited`" (re-review M5). The fake is a small Node script passed as `executable`: it speaks `ready`/`hello`, and on `eval` writes the marker to stdout and exits 1. It fails if `#exited` awaits `close()` before `openAll()`. |
| BUNK-023 | bun-target detached + `#killGroup`; children.ts `g`/`-g` | e2e† `test_death_kills_process_group`; T† `children.test.ts` "BUNK-023: reaper g line kills the group under /bin/sh; -g forgets it" (L5) |
| BUNK-024 | bootstrap `emitStream` | e2e† `test_all_writers_published_before_reply` |
| BUNK-025 | same | e2e† `test_stdout_stderr_interleaving` |
| BUNK-026 | late-output.ts, kernel-core, evaluator, bootstrap | e2e† `test_late_output_attributed_and_replayed`, `test_late_output_cap_reports_dropped`; T† `late-output.test.ts` |
| BUNK-027 | target.ts, bun-target `hello`, bootstrap | e2e† `test_marker_lookalikes_do_not_stall` (lookalikes via `Bun.write(Bun.stdout)` and child `printf`, including a trailing partial `\x1b[cdpk:` then `await`; M3); T† `pipe-demux.test.ts` "BUNK-027"; e2e† `test_nonce_not_in_child_env` (M2: `Bun.spawnSync(["env"])` output has no nonce) |
| BUNK-028 | frames.mjs; decoder flush | e2e† `test_large_and_many_writes_exact`; T† `frames.test.ts` "BUNK-028: 100 MiB line in 64 KiB chunks, each byte scanned once" |
| BUNK-029 | bootstrap `describeError` | e2e `test_throw_any_value` (parametrized) |
| BUNK-030 | evaluator race; handlers | e2e† `test_unhandled_during_cell_fails_cell` |
| BUNK-031 | handlers → `late` | e2e† `test_unhandled_after_cell_is_late_output` |
| BUNK-032 | kernel-core `#evaluateCell` | e2e† `test_object_literal_cell_runs_once`; T† `kernel-core-retry.test.ts` |
| BUNK-033 | display.mjs, evaluator, bun-target, kernel-core | e2e† `test_unformattable_result_is_error` (`$display` symbol, display.mjs:29) |
| BUNK-034 | kernel-core watermark | T† `stop-on-error.test.ts` (FakeChannels with a pending `shellQueued()`; the discriminating test); e2e `test_stop_on_error_aborts_queued` (black-box only; passes on today's mechanism, M10) |
| BUNK-035 | primordials.mjs + call sites incl. display.mjs, introspect.mjs | e2e† `test_shadowing_runtime_globals[name]`, parametrized over `Buffer, process, console, JSON, Promise, Object, Map, Set, String, Error, Symbol, Reflect, TextDecoder, Uint8Array, Atomics`. P1a asserts output, `prompt`, display of a result and `inspect`. **P2 adds** checkpoint and rollback assertions to the same test (re-review M4). T† `primordials.test.ts` free-identifier check over every listed module |
| BUNK-036 | bun-target `#writeStdin` | T† `bun-target.test.ts` "BUNK-036" |
| BUNK-037 | children.ts; bun-target interrupt | T† `children.test.ts` "BUNK-037: descendantsFrom"; e2e† `test_interrupt_sigints_descendants_not_runtime` (see 8.1); T† `children.test.ts` "BUNK-037: interrupt targets exclude the cell-start snapshot"; e2e† `test_BUNK_037_earlier_cell_child_survives_later_interrupt`, `test_BUNK_037_interrupted_cell_child_gets_sigint` |
| BUNK-038 | evaluator abort → inactive token | e2e† `test_interrupt_awaiting_cell_then_late_output` |
| BUNK-039 | bun-target interrupt fallback | e2e† `test_busy_interrupt_kills_group_and_restores` |
| BUNK-040 | bun-target `bunLaunchCommand` | T† `bun-target.test.ts` "BUNK-040"; e2e† `test_no_auto_install` (stub registry hit count 0) |
| BUNK-041 | bun-target restore failure path, `RESTORE_TIMEOUT_MS`, private `restoreEvents`; store `markUnrestorable` | T† `bun-checkpoint.test.ts` "BUNK-041: restore kills the runtime → one clean relaunch, all names lost, not retried; no second exit note or `comm_close`; original reason kept" (KernelCore + FakeChannels + real Bun; restore made fatal through the internal test hook, R11); T† "BUNK-041: restore that never replies times out" (injected `restoreTimeoutMs` and a hook making the restore op hang until killed) |
| BUNK-042 | kernel-core `#phase`/`#interruptedBeforeRun`, skip `afterCell` if not evaluated; bun-target `#ckpt` state machine, `ckptStart` | T† `checkpoint-interrupt.test.ts` (real Bun, KernelCore + FakeChannels; deterministic hold, re-review M5). Setup: a binding `held = { get v() { fs.writeFileSync(SPIN); while (fs.existsSync(HOLD)) {} return 1 } }`, where serialize invokes the getter (P1). The test creates `HOLD`, starts the cell, and waits for the `SPIN` file, which proves `ckptStart` was sent. Cases: (a) "pre, one interrupt" (grace injected large): remove `HOLD`; the reply is `Interrupted`, the cell's own marker file is absent (no eval), the pid is unchanged, and `rollback()` then targets the earlier failed cell, not this one (M2). (b) "post, one interrupt": status kept, post not in `checkpoints()`, pid unchanged. (c) "second interrupt escalates": `HOLD` is never removed; the second interrupt brings a restore notice with reason `interrupt`. (d) "grace escalates": injected grace 0, one interrupt, same outcome as (c). (e) "before ckptStart is ordinary" (re-review H-1): a prior cell's timer spins until `STOP` after writing `BUSY`; wait for `BUSY`, start the next cell, interrupt; the reply is `Interrupted`, the runtime restarts, and the next cell answers. Every step waits on files, never on time. |
| BUNK-043 | kernel-core `afterCell` rejection handling; restore notice | e2e† `test_death_during_post_checkpoint_replies_ok` (an `ok` cell plus a binding with a getter that calls `process.exit` when serialized: the post checkpoint kills the runtime, the reply is `ok`, and the next cell's notice says "from before cell [N]") |

---

## 8. Test plan

### 8.1 `test/e2e_robust/` (pytest + jupyter_client over real ZMQ)

Run with `uv run --with pytest==8.3.4 --with jupyter_client==8.6.3 pytest -p no:cacheprovider -q
test/e2e_robust`. These are dev tools run through uv; the repo gains no dependency.

**`conftest.py`:**
- Session fixture: a temp `JUPYTER_DATA_DIR`, then install `cdp-bun` and `cdp-bun-nockpt`
  (`--no-checkpoints`). `CDPK_E2E_CLI` is honoured.
- `kernel` / `kernel_nockpt`: a fresh KernelManager in a fresh cwd for every test.
- `finally`:
  1. Collect the descendants of the kernel pid with `ps -A -o pid=,ppid=`.
  2. `shutdown_kernel(now=True)`.
  3. SIGKILL the collected pids that are still alive.
  4. Remove the cwd.

  Only pids from that tree are killed. No pattern kill.

**`harness.py` `Client`:**
- One iopub pump records every message by parent, with a global arrival sequence, so late output can be
  asserted.
- Methods: `execute`, `reply`, `run`, `wait_for(pred)`, `wait_file`, `interrupt`, `bun_pid`, and `alive(pid)`,
  which is false for zombies.
- Every wait has `HANG_GUARD_S = 120`, which only turns a hang into a failure. No assertion depends on
  elapsed time. Interrupt tests wait for a "started" marker; there are no sleeps.

**BUNK-037 assertions, as allowed by S8:**
- The child's trap file appears. This shows the descendant got SIGINT.
- The reply is `Interrupted`.
- Either `process.pid` is unchanged, or the next cell's notice has `state_reset` with reason `interrupt`.
- The child is awaited asynchronously (`await $\`sh -c …\``), so the ping usually answers. The test accepts
  both outcomes and never asserts which path ran.

**Files:** `test_checkpoints.py` (001-017), `test_runtime_death.py` (018-023, 041 smoke, 043),
`test_output.py` (024-028), `test_errors.py` (029-036), `test_interrupt.py` (037-039, 042 smoke) and
`test_supply_chain.py` (040).

### 8.2 node:test

New:
- `checkpoint-store.test.ts`;
- `checkpointer.test.ts` (Node, with `node:v8` serialize injected);
- `frames.test.ts`, `late-output.test.ts`;
- `bun-checkpoint.test.ts` and `checkpoint-interrupt.test.ts` (real Bun, with the `hasBun()` skip);
- `stop-on-error.test.ts`, `kernel-core-retry.test.ts`, `discard-checkpoints.test.ts`, `primordials.test.ts`;
- `test/fixtures/fake-bun.mjs`, a fake runtime for the bun-target C1 test (re-review M5).

Internal launch options for tests only (re-review H-1, M1, R11): `interruptGraceMs`, `restoreTimeoutMs`, and
`testHooks.restore: "exit" | "hang"`. None of them is a CLI flag, env var or kernelspec field. They follow the
existing `startTimeoutMs` pattern.

Extended: `bun-target`, `pipe-demux`, `children`, `kernelspec` and `transform` (`EVAL_NAMES_TAG` agreement).
`fake-channels.ts` gains a settable `shellQueued()`.

### 8.3 Baseline fixes (P0)

- **`target-start.test.ts:46-58,61-70`:** the fake writes the pid with `echo $$ > pid.tmp && mv pid.tmp pid`.
  A missing file means the runtime was killed before `mv`, which passes. Otherwise assert `pid > 0`, then run
  the bounded wait-until-dead loop.
- **`usage.test.ts:182-197`:** the cell writes a `started` file, then spins until a `stop` file exists. The
  test asserts `kernel_cpu > 0` while the cell is pending, then writes `stop`. The `< 1000 ms` and `>= 50`
  assertions go. workerd loses only the time assertion.
- **`kernelspec.test.ts:212`:** use `unlinkSync`.
- **`bun-target.test.ts:93,104`:** wait on `"started"` stream text instead of sleeping.

### 8.4 `make spec-coverage`

`scripts/spec-coverage.mjs` reads `^- (BUNK-\d{3}):` from the spec, credits each id to its enclosing test
(TS `test(`/`it(` name, Python `def test_` docstring), prints them, and exits 1 on any missing id. It has its
own fixture test.

### 8.5 Makefile

Add the targets `e2e-robust` and `spec-coverage`, and extend the `quiet` grep with pytest summary lines. From
P3 on, `verify: check test spec-coverage e2e e2e-robust`.

---

## 9. Phases (each is test-first, ends green, and is one reviewable diff for a `worker`)

**P0: harness and baseline.**
- Write first: run `make test` and see the three baseline failures.
- Fix: the four baseline bugs, `spec-coverage` with its fixture test, the Makefile targets, and the e2e_robust
  conftest and harness with a smoke test.
- Done when `check`, `test`, `e2e RUNTIME=bun` and the e2e-robust smoke test pass. `spec-coverage` runs and
  lists every id as missing, which is the expected non-zero exit.

**P1a: channel and output** (024, 025, 027, 028, 035, 040). It has no dependency on ALS, `late` or
checkpoints (re-review M4).
- Write first:
  - e2e: `test_output.py` 024/025/027/028, `test_shadowing_runtime_globals` (output, `prompt`, result
    display and `inspect` only), `test_nonce_not_in_child_env` and `test_no_auto_install`;
  - T: `frames`, `pipe-demux` (nonce), `primordials` (covering bun-channel, frames, bootstrap paths,
    display.mjs and introspect.mjs), and `bunLaunchCommand`.
- Implement:
  - `frames.mjs` with honour-binary-only-when-expected (only `hello` and plain replies exist yet);
  - `hello`, the nonce and the pre-hello send queue;
  - the plain `stream` path with decoder flush, with **no `late` branch**;
  - the filtered `__cdpk_send` via `send()`;
  - `primordials.mjs`, used by display.mjs and introspect.mjs too;
  - `--no-install`.

**P1b: errors, interrupt, process group, drain, late output** (018, 022, 023, 026, 029-034, 036-039).
- Write first:
  - e2e: `test_errors.py`, `test_interrupt.py`, `test_runtime_death.py` 018/022/023, and the late-output
    tests;
  - T: pipe-demux C1, the bun-target fake-runtime C1 test, `stop-on-error`, `kernel-core-retry`, `children`
    (`descendantsFrom`, reaper `g`/`-g`), and bun-target 018/036.
- Implement, in this order inside the phase:
  1. ALS `cellContext` and `activeToken`;
  2. then the `late` message and the `emitStream` late branch;
  3. `LateOutput`;
  4. detached spawn, `#killGroup` and the reaper;
  5. 3.2 with frozen reason and note and permanent `openAll`;
  6. `RuntimeExited`;
  7. descendant SIGINT gated on a running cell, with the post-race exit re-check;
  8. the retry rule, the watermark, `broadcastResult`, and the stdin guards.

**P2: checkpoints and rollback** (001-017, 042).
- Write first:
  - T: `checkpoint-store`, `checkpointer` (incl. 019/020 per-binding mode), `bun-checkpoint` (incl. 011
    fallbacks), `checkpoint-interrupt` (cases a-e), `discard-checkpoints`, and the transform names tag;
  - e2e: `test_checkpoints.py`, and the checkpoint/rollback assertions added to
    `test_shadowing_runtime_globals`;
  - kernelspec 008.
- Implement:
  - `checkpoints.ts` with the /4 cap and the four-member protected set;
  - `checkpoint.mjs` with `applyRestore` in both modes;
  - the `checkpoint` op with `ckptStart`;
  - `beforeCell`/`afterCell`, skipping `afterCell` for cells that were not evaluated;
  - the BunTarget `#ckpt` state machine with `interruptGraceMs`;
  - the `call`/`callReply` path with the ALS token check;
  - async `rollback`/`checkpoints` with `.d.mts` types;
  - the always-emitted, first-line-anchored names tag;
  - `--no-checkpoints`.

**P3: restore after death** (019-021, 041, 043).
- Write first: `test_runtime_death.py` 019/020/021/043, bun-checkpoint 041 (fatal and hanging restore), store
  `lastAssignedBy`, and `state-reset` (node: no extra notice).
- Implement:
  - the `restore` op (`atomic:false`) with `RESTORE_TIMEOUT_MS`;
  - restore in `launch` with the private `restoreEvents` and one clean relaunch;
  - `#resetPending`, gated on `restoresState`, kept until a non-silent cell;
  - the single `state_reset`;
  - the BUNK-043 handling.
- Add `spec-coverage` and `e2e-robust` to `verify`. Done when `make verify` passes.

**P4: docs.**
- New `docs/IMPLEMENTATION.md`.
- `integration-bun.md`: checkpoints, async rollback, `--no-checkpoints`, interrupt behaviour, and the M5
  limits (daemons die with the group, no tty, SIGINT only while running).
- `known-gaps.md`: the spec's limits, R-items, and the pinned memory of reference-only values.
- `jupyter-api.md`, and a CHANGELOG Unreleased entry.

Each phase ends with an independent review.

---

## 10. Issues with the spec

S1 to S13 have all been adopted into the spec: S10 as the /4 per-checkpoint cap, S11 as `await
jupyter.checkpoints()`, S12 as the list of allowed prototypes, and S13 as the note on pinned reference-only
values. No open spec issues remain.

One note for the spec owner, not a conflict: BUNK-042's escalation after `INTERRUPT_GRACE_MS` kills a
checkpoint that is legitimately slow (hundreds of MiB) on the first interrupt plus 500 ms. That is the
specified trade-off. R12 records it.

---

## 11. Open risks

- **R1:** state is serialized twice per cell: pre, and post for both statuses. 64 MiB of state costs ~0.3 s
  per cell at the probed rate. The spec mandates both.
- **R2:** the walk's size estimate is approximate. Strings, typed arrays and entry counts dominate it, but
  object-heavy graphs can serialize somewhat larger than estimated. The real size is re-checked after
  serialize, so no limit is exceeded, but a binding just under the estimate can still cost one oversized
  serialize.
- **R3:** wyhash plus length is the dedup key; a collision is negligible (~n²/2^65).
- **R4:** the walk is O(objects) on every checkpoint. To be measured in P2 as a bench, not a test.
- **R5:** ALS is unverified for native socket and fs callbacks and `Bun.serve` handlers. Writes from those may
  count as current-cell output.
- **R6:** BusyBox `ps` rejects `-A` in Alpine images. Descendant SIGINT then degrades (logged) to the group
  kill only.
- **R7:** a detached bun relies on the reaper's `g` line and fd-3 EOF when the host dies. The children tests
  are Linux-only, so this is unverified in macOS CI.
- **R8:** every JS write costs one JSON line plus two gated markers. If P1a measurements show that matters,
  coalesce writes host-side.
- **R9:** secret values stay in host memory for up to the protected set plus `CHECKPOINT_KEEP` checkpoints.
- **R10:** restore uses the same Bun binary only. If `deserialize` fails it is reported as `lost`, or as a
  BUNK-041 failure.
- **R11:** the BUNK-041 "restore kills the runtime" test needs a test-only hook to make the restore fatal. It
  is an internal `launch` option, not a CLI flag or env var. If that is not acceptable, the test can use a
  real 256 MiB restore under a `ulimit -v` wrapper executable instead, which is Linux only.
- **R12:** BUNK-042 escalates after `INTERRUPT_GRACE_MS`, so an interrupt during a large but healthy checkpoint
  (more than ~500 ms of serialize) kills and restores the runtime. Reference-only bindings are lost then. The
  docs say so. The /4 cap bounds how long a checkpoint can take.
- **R14:** the C1 drain caps trade order for liveness when an escaped daemon holds a pipe open. Bytes read
  after the cap appear after the reply (re-review L8).
- **R13:** the BUNK-043 test relies on a getter that `serialize` invokes. If a future Bun stops invoking
  getters, the trigger must change to an injected hook (R11).

---

## 12. Review resolutions

### 12.1 Review 1 resolutions (revision 2)

| Finding | Resolution | Where |
|---|---|---|
| C1 kill during output wedges kernel | Close demuxes (no new gate waits), then permanent `Gates.openAll()`, then bounded await of `close()`/`#messages`; unit test for a gated marker with no message | 3.2 step 4; 7 (022) |
| H1 failed pre evicted | Failed cell's pre protected (spec BUNK-005); e2e fail → ok → rollback | 2.5; 7 (005) |
| H2 rollback deletes current cell's names | `hoistForEval` emits `/*cdpk:names=[…]*/`; exactly those names are skipped | 2.7; 7 (012) |
| H3 NaN / non-configurable | `Object.is`, configurable-only baseline rule, non-configurable → ref, all-or-nothing validate-then-apply | 2.1, 2.2, 2.7; 7 (013) |
| H4 forged `binary` | `binary` honoured only on replies to pending `BINARY_REPLY_OPS` (host) and host frames (runtime); `__cdpk_send` filters kinds and `binary` | 2.3 |
| H5 restore crash loop | One clean relaunch, `markUnrestorable`, everything reported lost (BUNK-041) | 3.3; 7 (041) |
| H6 interrupts during checkpoint / drain | `#phase` deferral (BUNK-042; superseded in revision 3 by the `ckptStart` state machine, see 12.2); `interrupt()` no-op after exit; frozen stop reason | 2.4, 2.6, 3.2, 5.2; 7 (018, 042) |
| M1 serialize before size check; pinned values | Walk estimate classifies `too-large` without serializing; `hashTables` hold no live values; known-limit wording S13 | 2.2; 10 |
| M2 nonce leaks via env | Nonce sent in fd-3 `hello`; no env var; e2e checks child env | 4.3; 7 (027) |
| M3 027 test bypassed pipes | Lookalikes written through `Bun.write(Bun.stdout)` and child `printf`, plus a partial prefix | 7 (027) |
| M4 primordials too narrow | Wider capture list; acorn free-identifier test; e2e parametrized over 15 names | 4.4; 7 (035) |
| M5 SIGINT unconditional; setsid effects | SIGINT gated on a running cell; daemons/tty documented (spec known limits, integration-bun.md) | 5.1, 3.1, 9 P4 |
| M6 silent request hides notice | Notice kept pending until a non-silent cell | 3.3; 7 (021) |
| M7 death during ok cell's post | Reply `ok`; notice says state is from before the cell (BUNK-043) | 2.6, 3.3; 7 (043) |
| M8 idle death loses failed cell's progress | Post checkpoint also for failed cells (BUNK-002); diff computed from post vs pre, no diff op | 2.6, 3.3 |
| M9 second transport | Async `rollback`/`checkpoints` over fd-3 `call`/`callReply`; stdin `ckpt` dropped; one `applyRestore` | 2.3, 2.7 |
| M10 non-discriminating tests | † marks; 022 writes through pipes; 037 asserts the S8 outcome set; 006 e2e added; 034/009 discriminating tests named | 7, 8.1 |
| L1 Error subclasses | Error → ref; spec limit rewording S12 | 2.2; 10 |
| L2 proxy traps in walk | `isProxy` before any reflective call | 2.2 |
| L3 decoder state across cells | Decoders flushed at barriers and cell end; valid-UTF-8 caveat | 4.2 |
| L4 dedup without acknowledgement | `base` = host-acknowledged id | 2.3 |
| L5 reaper pgid reuse | `-g<pgid>` after exit-time kill; `/bin/sh` test | 3.1; 7 (023) |
| L6 baseline descriptor; silent attribution; double state_reset | Baseline descriptors restored; `ranBetween` null for silent; exit note without `state_reset` for Bun | 2.1, 2.5, 3.3 |
| L7 rollback outside a cell | Throws unless an active non-silent cell token exists | 2.7; 7 (015) |
| L8 pid reuse in descendant kill | Accepted and documented; kill right after `ps` | 5.1 |

### 12.2 Re-review resolutions (revision 3)

| Finding | Resolution | Where |
|---|---|---|
| H-1 held interrupt never delivered | Deferral only after the runtime's `ckptStart`. Before it, the interrupt is ordinary (ping, then kill if busy). A second interrupt, or `INTERRUPT_GRACE_MS` after the first, escalates to the BUNK-039 kill and recover. kernel-core no longer swallows interrupts. | 2.3, 5.2; 7 (042 cases c, d, e) |
| M1a failed-restore exit leaks to the user | The restore attempt uses a private `restoreEvents` sink that swallows `exit`: no second note, no repeated `comm_close`, original reason kept | 3.3; 7 (041) |
| M1b restore can hang | `RESTORE_TIMEOUT_MS` deadline; expiry counts as a BUNK-041 failure | 1.1, 3.3; 7 (041) |
| M1c one bad blob discards all | `applyRestore` `atomic:false` for death restore (per binding, spec BUNK-019/020); rollback stays atomic | 2.7, 3.3; 7 (019, 020) |
| M2 interrupted-before-run cell counted as failed | `afterCell` skipped for cells that were not evaluated; no `setStatus`, no notice | 2.4, 2.6; 7 (042 case a) |
| M3 single cap contradicts spec | `CHECKPOINT_SINGLE_MAX_BYTES = TOTAL/4`; S10-S13 marked adopted | 1.1, 2.5, 10 |
| M4 primordials scope; P1a not green alone | display.mjs and introspect.mjs import primordials and are in the acorn test. 035 e2e staged (P1a output/prompt; P2 checkpoint/rollback). P1a has no `late` branch; P1b orders ALS before `late`. | 4.2, 4.4, 9; 7 (035) |
| M5 two non-discriminating tests | BUNK-042 held by a getter spinning on a `HOLD` file plus a `SPIN` marker, with injected grace; new bun-target C1 test with a fake runtime that writes a gated marker and exits | 7 (022, 042); 8.2 |
| M6 BUNK-011 notice undefined without a diff | Fallback texts and metadata for "post not taken" and "no pre" | 2.6; 7 (011) |
| L1 sends before `hello` | `send()` queues until `hello`, then flushes with nonce markers | 4.3 |
| L2 interrupt straddling the exit | `#exitedOnce` re-checked after the ping race; note frozen with the reason | 3.2, 5.1 |
| L3 names-tag edges | Always emitted (`[]` when empty), read only from line 1, malformed → `[]` and logged; initializer-less `var` kept and documented | 2.7 |
| L4 token check | `cellContext.getStore() === activeToken`, plus a non-null count; e2e from an earlier cell's timer | 2.7; 7 (015) |
| L5 `#resetPending` on node/deno | Gated on `restoresState`; node test asserts no extra notice | 3.3; 7 (021) |
| L6 forged barrier via `__cdpk_send` | Filter strips `barrier`/`binary` and re-sends through `send()` | 2.3 |
| L7 timer changes credited to N-1 | `ranBetween` is null when no evaluate ran since the previous checkpoint | 2.5; 7 (021) |
| L8 drain window | `RuntimeExited` stored at step 1 for requests during the drain; cap trade-off documented (R14) | 3.2, 11 |

---

## 13. Implementation deviations (P2, P3)

| Where | Design | As built | Why |
|---|---|---|---|
| 2.2 classify | Accessors inside plain data are skipped by the walk; serialize invokes them (known limit) | Any binding holding an accessor anywhere is `ref`, reason `accessor`; no user getter runs during a checkpoint | `test/e2e.py` `inspect_runs_nothing` failed once post-cell checkpoints serialized a getter. The spec's Known-limits line "Deep copies invoke getters on plain objects" no longer applies (P4 docs must drop it). |
| 7 (042, 043), R11, R13 | Hold/kill a checkpoint with a getter serialize invokes | Test-only checkpoint request field `testHook: {exit} \| {hold, spin}`, set through the internal launch option `testHooks.runtimeCheckpoint`; plus a `checkpoint-started` trace event so tests know the host read `ckptStart` | Consequence of the row above. Not a CLI flag, env var or kernelspec field. |
| 7 (043) | e2e `test_death_during_post_checkpoint_replies_ok` | node:test `bun-checkpoint.test.ts` "BUNK-043" (real Bun, KernelCore) | No black-box way to kill the runtime inside the post checkpoint without the hook. |
| 2.6 notice | Two diff parts | Also `Removed: …`, and "No bindings differ from before it ran." when empty | Unspecified cases. |
| 2.3 dedup | `blob:null` when the same name's hash is in `hashTables[base]` | Any name's hash in `hashTables[base]` | Same bytes, same blob; still only against an acknowledged base. |
| 3.3 restore | `withStartTimeout` | `withDeadline` helper; a runtime that exits right after replying to `restore` also counts as a BUNK-041 failure | Error text; no silent loss. |
| 3.3 notice | — | `testHooks.restore` and `runtimeCheckpoint` are one-shot (spent on use) | So a later death in the same test restores normally. |
| 8.1 | 011 notice asserted before `execute_reply` by arrival order | Asserted as `error` < notice < `idle` on iopub | iopub and shell are separate sockets; their relative arrival order is not observable. kernel-core publishes the notice before sending the reply. |
| 3.3 | Exit note carries `state_reset` | For `restoresState` targets the exit note carries `runtime_exited`; the restore notice is the one `state_reset`. P1b interrupt e2e helper accepts either with reason `interrupt` | L6 (one state_reset per death). |
| 2.2 classify (review p2p3 F2, F7) | Walk estimates size (16 B/entry, 2 B/char) and classifies `too-large`/`over-total` before serialize | No estimate. The walk sums the byte length of each distinct underlying `ArrayBuffer` (a typed array or `DataView` counts its whole buffer) and refuses before serialize only when that sum is over the limit; everything else is classified on the real `serialize` length | BUNK-003/005 as amended. Cost: a large plain value is serialized once before it is found too large. |
| 2.2 classify (F4, F9) | Accessors checked on plain objects and arrays only | Every reached object: non-extensible (frozen/sealed) -> `ref` `non-extensible`; own symbol key -> `ref` `symbol-key`; own accessor on any plain/array/Map/Set/Date/RegExp/boxed object -> `ref` `accessor`. Own names of typed arrays/`DataView`/`ArrayBuffer` are not listed (that would enumerate every index; serialize does not read them, so no getter runs) | BUNK-007 and Known limits as amended. |
| 2.5 rollback (F1, F6) | `skip` = the calling cell's names, untouched; any non-configurable conflict throws atomically | `declared` replaces `skip`: a declared name is restored from the checkpoint, or set to `undefined` (`cleared`) when the checkpoint lacks it. Each write is prechecked: equal value -> no write; non-configurable writable data -> value-only write; otherwise `blocked` (left unchanged, others restored, never a raw TypeError). The atomic throw remains only for an unrestorable copy or a gone live reference. Report: `{from, restored, removed, cleared, blocked, referenceOnly, kept, lost}` | BUNK-012 as amended. Note: a function declared in the rolling-back cell is published on entry, so a rollback in that cell resets it, as JS hoisting implies. |
| 2.4 retention (F3) | Protected checkpoints count towards `CHECKPOINT_KEEP` | Protected ones are kept in addition to the newest `CHECKPOINT_KEEP` unprotected; the total-bytes bound still evicts the oldest unprotected | BUNK-005 as amended. |
| 2.5 failed cell (F5, F10) | Only status `error` is a failed cell | `Died` (RuntimeExited) counts too (`isFailedStatus`). When the most recent failed cell has no kept pre-cell checkpoint but an older failed one does, rollback() refuses naming both and suggests `rollback({ to: n })` instead of claiming none is kept | Spec "Failed cell" term; BUNK-012/015. |
| 3.3 restore (F8) | A restore counts as failed only if the runtime is dead when its reply is handled | A restored runtime that exits before any cell completes on it marks the source and every checkpoint it took unrestorable, so the next launch is one clean runtime (BUNK-041). Exception: a kill the kernel made for an interrupt (BUNK-039/042) does not count | BUNK-041 as amended; the user stopping a long first cell should not lose the restored state. |
| 1 packaging (review full F1) | — | `checkpoint.mjs` in `RUNTIME_FILES`, a test that every relative runtime import is published, and bootstrap exits `70` with the error on stderr when it fails before the channel is up (instead of the uncaught-exception handler swallowing it) | Fail fast; the host already rejects launch with the early stderr. |
| 4 output (full F2, F8, F10a) | Any frame after the evaluator ended the cell is `late` and held | kernel-core holds a late frame for replay only once that cell's `execute_reply` was sent; earlier ones are published once under the cell. Late output from a cell no longer remembered is published with an empty parent header. The generic failure path flushes before the reply | BUNK-024..026. |
| 5 interrupt (full F3, F6, F7) | Abandoned requests surface as KernelError | Every pending request on exit rejects with `Interrupted` (interrupt-caused) or `RuntimeExited` naming the code/signal. `#ckpt.started` is re-checked after the ping times out before killing. Descendant SIGINT is sent only if the same cell is still running when `ps` returns | BUNK-018/037/039/042. |
| 1 channel (full F5, F9) | `reply`/`ready` frames unauthenticated; one throwing delivery poisons `#messages` | `reply` frames carry the nonce and are checked; `ready` (sent before the nonce is known) is accepted once only. Each `#messages` link catches, logs and counts its failure (`deliveryFaults`) | BUNK-027. |
| 4 primordials (full F4) | URL, btoa, timers etc. read at call time | Captured in `primordials.mjs` (URL, btoa, atob, setImmediate, set/clearTimeout, set/clearInterval, crypto, AbortController, queueMicrotask, structuredClone, performance) and used by every runtime file the guard test scans | BUNK-035. |
| CLI (full F10b) | — | `--no-checkpoints` is refused for any runtime but bun; the nockpt kernelspec's display name ends with " (no checkpoints)" | Clear error, distinguishable in launchers. |
| 2.5 rollback retry (review-3 N4) | A retry cell's own pre-cell checkpoint keeps the failed attempt's pre-state | After a successful rollback the calling cell's pre-cell checkpoint is replaced with a checkpoint of the restored bindings (`rebaseCheckpoint` in `runtime/bootstrap.mjs`, `#answerRebase` in `src/bun-target.ts`, `replacePre` in `src/checkpoints.ts`); a failed replacement is a stderr line and the rollback stands | `await jupyter.rollback(); ...` that fails again restores the same clean state; work is not repeated. |
| 2.5 rollback after death (N1) | Rolling back to an earlier runtime's checkpoint throws on its live references | Deep copies are restored; reference-only bindings are `lost` (reason "the live reference died with an earlier runtime") and left unchanged; no throw. A remaining atomic refusal (an undeserializable copy) says to pass `keep: [...]` | Rollback is the recovery tool after a death; refusing it defeats the purpose. |
| 2.5 report (N7) | `blocked` is a list of names | `blocked` is `{ name, reason }[]` with the real error text; `cleared` lists the calling cell's declared names set to undefined; declared names are restored or cleared, never left untouched | Reasons let the user act; no silent state. |
| 2.5 failed cell (N2, F5) | `Died` counts as failed | An interrupt-killed busy cell (BUNK-039) and a runtime that died during its pre-cell checkpoint also count (`checkpoints()` `failed: true`, default rollback target); an interrupt before the cell ran (BUNK-042) does not | The state after such a cell is partial or lost; rollback must be the default. |
| 3.3 restore (N3, BUNK-041) | A restored runtime that exits before any cell completes marks the checkpoint unrestorable | Only a death while idle after a restore, before any cell completed, is a failed restore; a death while a cell runs is restored per BUNK-019 | Re-running a crashing cell after a restore keeps the data. |
| 2.2 classify (N6, BUNK-007) | Deep copies of any value that serializes | A non-enumerable own property, a named property (expando) on Date, RegExp, boxed primitives, typed arrays, ArrayBuffer or DataView, or an accessor on any built-in makes the binding `ref` (reasons `non-enumerable`, `named-property`). Map/Set/Array enumerable expandos still copy | serialize silently drops these properties; fail closed. |
| 2.2 classify typed arrays (N6) | Own-property check via `getOwnPropertyNames` | Typed arrays are checked by parsing `bun:jsc` `describe()`, failing closed (unparsable output is `ref`) | `getOwnPropertyNames` on a typed array is O(length): measured 20 s at 16M elements. |
| 4 output (N5, G8, BUNK-026) | Output with no cell is attributed to the last cell | Output that carries no cell (a subprocess writing while idle, or during a silent, complete, inspect or comm request) is held and replayed at the start of the next non-silent cell under `[cdp-kernel] output from an unknown cell:`, and shown at once under the last non-silent cell, never only under a silent/comm/inspect request; a request's own JS output stays with that request | Lost or misplaced output hid real errors. |
| usage test (G10) | `test/usage.test.ts` asserts `kernel_cpu` grows between two replies | "kernel_cpu covers the CPU the measured process burns between two replies" asserts `kernel_cpu >= 100 * burn / window` | `kernel_cpu` is a per-window percentage, so before/after growth is not meaningful. |
| 2.4 retention (N8) | The newest checkpoint from the current runtime is protected | Removed: it is always the newest checkpoint, which is already protected; the store test no longer claims to check it | Dead code and a test that checked nothing extra. |
