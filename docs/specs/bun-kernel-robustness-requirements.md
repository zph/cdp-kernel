# Bun kernel robustness — EARS requirements

**System:** cdp-kernel running the Bun target (`cdp-kernel kernel --runtime bun`), called "the kernel" below.
Its parts are the kernel host (the Node process that speaks Jupyter) and the runtime (the Bun child that runs cells).
**Base:** `32de801` on `main`, branch `zh-bun-kernel-hardening`.
**Purpose:** run Jupyter notebooks on the Bun kernel. The kernel must never lose output, must stay
usable after one cell fails, and must let the user resume from the failed cell using the state
from just before it ran.

Sources: an audit of robustness (`R-*` findings), dependencies, tests and state snapshots, kept outside
this repository. Each requirement names the audit finding it closes.

Terms:
- **User binding:** a top-level name that a notebook cell declared or assigned. On Bun every such name is
  an own property of `globalThis` added after bootstrap (src/transform.ts `hoistForEval`), or a
  bootstrap-time global whose value a cell replaced (e.g. `const fetch = …`).
- **Checkpoint:** a record of every user binding at one moment (see BUNK-001..005).
- **Deep copy:** a structured-clone serialization of a value (`bun:jsc` `serialize`), held by the host.
- **Live reference:** the value itself, held by the runtime. It is lost if the runtime dies.
- **Failed cell:** a cell whose `execute_reply` has status `error`, including one ended by the runtime's
  death (`RuntimeExited`) or by an interrupt, except as BUNK-042 says.

## Checkpoints

- BUNK-001: WHERE checkpoints are enabled, WHEN an `execute_request` that is assigned an execution count
  (not `silent`, `store_history` true) is about to run, the kernel SHALL
  record a pre-cell checkpoint of every user binding before any statement of the cell runs.
- BUNK-002: WHERE checkpoints are enabled, WHEN a cell completes while the runtime stays alive (status `ok`
  or `error`), the kernel SHALL record a post-cell checkpoint of every user binding.
- BUNK-003: For each user binding, a checkpoint SHALL hold a deep copy WHEN the value can be serialized
  within `CHECKPOINT_BINDING_MAX_BYTES`. Otherwise it SHALL hold a live reference and mark the binding
  `reference-only`. The size limits of BUNK-003 and BUNK-005 SHALL be applied to the serialized byte size;
  a typed array or `DataView` SHALL count the whole byte length of its underlying buffer.
- BUNK-004: The kernel SHALL keep the deep copies of a checkpoint in the kernel host process, and they
  SHALL be complete in the host before the first statement of the cell runs.
  This is what lets them survive the death of the runtime.
- BUNK-005: The kernel SHALL keep at least the newest `CHECKPOINT_KEEP` checkpoints, and SHALL bound the
  total deep-copy bytes it keeps by `CHECKPOINT_TOTAL_MAX_BYTES`, discarding the oldest checkpoints first.
  It SHALL never discard the newest checkpoint, the newest pre-cell checkpoint, or the pre-cell checkpoint
  of the most recent failed cell. These protected checkpoints SHALL NOT count towards `CHECKPOINT_KEEP`. A single checkpoint's
  deep copies SHALL NOT exceed `CHECKPOINT_TOTAL_MAX_BYTES / 4`; bindings beyond that are `reference-only`.
- BUNK-006: IF making the deep copy of a binding throws, THEN the kernel SHALL mark that binding
  `reference-only`, and the cell SHALL run exactly as it would without checkpoints.
- BUNK-007: Taking a checkpoint SHALL NOT replace, rebind or delete any user binding, and SHALL NOT run
  user code. A value that reaches an accessor property, at any depth and including own properties of a
  `Map`, `Set` or any other built-in, SHALL be `reference-only`. So SHALL a value whose deep copy would
  drop an own property: a non-enumerable property, or a named property on a built-in such as `Date`,
  `RegExp`, a typed array, an `ArrayBuffer` or a boxed primitive.
- BUNK-008: WHEN the kernel is started with `--no-checkpoints`, it SHALL take no checkpoints, and
  `await jupyter.rollback()` SHALL throw an error saying checkpoints are off.
- BUNK-009: WHEN the frontend requests a kernel restart (`shutdown_request` with `restart: true`), the
  kernel SHALL discard every checkpoint.

## Recovery after a failed cell (runtime alive)

- BUNK-010: IF a cell fails while the runtime stays alive, THEN the kernel SHALL leave the user bindings as
  the cell left them, and SHALL keep that cell's pre-cell checkpoint.
- BUNK-011: IF a cell fails while the runtime stays alive, THEN the kernel SHALL write a notice to that
  cell's stderr, before its `execute_reply`. The notice SHALL list the bindings the cell added, the bindings
  whose value differs from the pre-cell checkpoint, and the call that restores them (`await jupyter.rollback()`).
- BUNK-012: WHEN a cell calls `await jupyter.rollback()`, the kernel SHALL restore the user bindings to the
  pre-cell checkpoint of the most recent failed cell, in four ways:
  - delete each binding added since that checkpoint;
  - assign a fresh copy of the deep copy for each serializable binding;
  - reassign the recorded live reference for each `reference-only` binding;
  - return a report listing the names restored, removed and reference-only.
  For a binding the calling cell itself declares, the kernel SHALL assign the checkpoint's value, or
  `undefined` if the checkpoint has none, rather than delete it, and the report SHALL list it.
  IF a binding cannot be assigned or deleted (for example it is non-configurable), THEN the kernel SHALL
  leave it unchanged, SHALL restore the other bindings, and the report SHALL list it as `blocked` with the
  reason.
  WHEN the rollback succeeds, the kernel SHALL replace the calling cell's pre-cell checkpoint with a
  checkpoint of the restored bindings, so that a later rollback after this cell fails restores the same
  state again.
  WHERE the target checkpoint was taken by an earlier runtime, the kernel SHALL restore its deep copies,
  SHALL report its `reference-only` bindings as lost, and SHALL NOT throw because their live references
  are gone.
- BUNK-013: WHEN a cell calls `await jupyter.rollback({ to: n })`, the kernel SHALL restore the pre-cell
  checkpoint of execution count `n` IF it is still kept. IF it is not kept, THEN the call SHALL throw an
  error naming the counts that are kept, and SHALL change nothing.
- BUNK-014: WHEN a cell calls `await jupyter.rollback({ keep: names })`, the kernel SHALL leave each listed
  binding unchanged.
- BUNK-015: IF `await jupyter.rollback()` is called and no failed cell has a kept checkpoint, THEN it SHALL throw
  an error saying so and SHALL change nothing.
- BUNK-016: WHEN a cell calls `await jupyter.checkpoints()`, the kernel SHALL return, for each kept checkpoint:
  its execution count, whether it is pre-cell or post-cell, its binding names, its `reference-only` names,
  its deep-copy byte size, and whether its cell failed.
- BUNK-017: A rolled-back cell that is run again SHALL see the bindings exactly as BUNK-012 restored them.
  Declaring an already-declared `const`, `let` or `class` name SHALL NOT raise "already declared".

## Recovery after the runtime dies

- BUNK-018: IF the runtime exits or is killed while a cell is running, THEN the kernel SHALL send that
  cell's `execute_reply` with status `error`, `ename` `RuntimeExited`, and an `evalue` naming the exit
  code or signal. It SHALL NOT report the cell as interrupted unless an interrupt caused the exit.
  (R-M-4)
- BUNK-019: IF the runtime dies while a cell is running, THEN WHEN the next runtime starts, the kernel
  SHALL restore the deep-copied bindings of that cell's pre-cell checkpoint before running the next cell.
- BUNK-020: IF the runtime dies while no cell is running, THEN WHEN the next runtime starts, the kernel
  SHALL restore the deep-copied bindings of the newest checkpoint before running the next cell.
  For BUNK-019 and BUNK-020, a binding whose deep copy cannot be restored SHALL be reported lost, and
  SHALL NOT prevent the other bindings from being restored. (re-review M1)
- BUNK-021: WHEN the kernel restores bindings into a new runtime, it SHALL write a notice to the stderr
  of the first non-silent cell to run after the restore, before that cell's code runs. The notice SHALL list:
  - the names restored;
  - the names lost (`reference-only`), each with the execution count of the cell that last assigned it.

  The notice's stream message SHALL carry metadata
  `cdp_kernel: { state_reset: true, reason, runtime, restored: [...], lost: [...] }`. (R-H-2)
- BUNK-022: IF the runtime dies, THEN the kernel SHALL publish every byte the runtime wrote to stdout or
  stderr before dying, before the `execute_reply` of the cell that was running, or before the restore
  notice when no cell was running. (R-M-4)
- BUNK-023: IF the runtime dies, THEN the kernel SHALL terminate every process in the runtime's process
  group. (R-H-3)

## Output integrity

- BUNK-024: The kernel SHALL publish every byte a cell writes to stdout or stderr before the cell
  completes, by any of: `console.*`, `process.stdout/stderr.write`, `Bun.write(Bun.stdout)`, `Bun.$`, or a
  child process that inherits stdout or stderr. It SHALL publish them on iopub with that cell's parent
  header, before the cell's `execute_reply`. (R-M-7)
- BUNK-025: The kernel SHALL publish the stdout and stderr writes of a cell in the order the cell made them:
  across both streams for writes made through `console.*` and `process.stdout/stderr.write`, and within
  each stream for other writers.
- BUNK-026: IF a cell's code writes output after the cell's `execute_reply`, THEN the kernel SHALL publish
  it with the parent header of the cell that wrote it, AND SHALL also publish it at the start of the next
  cell that runs, under a line naming the execution count it came from. At most `LATE_OUTPUT_MAX_BYTES`
  are held for the next cell, and the kernel SHALL report how many bytes it dropped beyond that.
  This applies to timers, un-awaited promises and interrupted cells. (R-H-5)
  Output that carries no cell (for example a subprocess writing while idle, or during a silent, complete,
  inspect or comm request) SHALL be held the same way and published at the start of the next non-silent
  cell, under a line saying its cell is unknown.
- BUNK-027: WHILE output is published, a cell writing text that looks like the kernel's internal output
  markers SHALL NOT stall, drop or misroute any output. (R-M-5)
- BUNK-028: WHEN a cell writes a single output of at least 1 MiB, or at least 10,000 separate writes, the
  kernel SHALL publish all of it, byte-identical and in order.

## Errors inside a cell

- BUNK-029: IF a cell throws any value (an `Error`, a string, `null`, `undefined`, a number or a plain
  object), THEN the kernel SHALL publish one `error` message and an `execute_reply` with status `error`,
  and SHALL be ready to run the next cell.
- BUNK-030: IF an uncaught exception raised by the running cell's code, or any unhandled promise
  rejection, happens while that cell is running, THEN the kernel SHALL complete that cell with status
  `error`. (R-M-1)
- BUNK-031: IF an uncaught exception happens after its cell completed, or comes from an earlier cell's
  timer (identified by async context), or an unhandled rejection happens while no cell is running, THEN the
  kernel SHALL deliver it as late output per BUNK-026, and SHALL keep the runtime alive. A rejection carries
  no async context, so one that happens while a cell is running is handled by BUNK-030. (R-H-1, P1b review)
- BUNK-032: WHEN a cell starting with `{` fails at runtime, the kernel SHALL report the error once, and
  SHALL NOT run the cell a second time. (R-H-4, AUDITFIX-016)
- BUNK-033: IF the cell's result value cannot be formatted for display, THEN the kernel SHALL complete the
  cell with status `error`. (R-M-11)
- BUNK-034: WHEN a cell fails while the request has `stop_on_error: true`, the kernel SHALL abort every
  `execute_request` that reached the kernel before the failed cell's `execute_reply` was sent. (R-M-6)
- BUNK-035: IF a cell declares or overwrites a global the runtime uses internally (for example `Buffer`,
  `process`, `console`, `JSON`, `Promise`), THEN the kernel SHALL keep sending replies and output. (R-M-9)
- BUNK-036: IF writing an `input_reply` to the runtime fails (EPIPE or a closed stream), THEN the kernel host
  SHALL keep running and SHALL discard that reply. (R-M-8, AUDITFIX-015)

## Interrupt

- BUNK-037: WHEN an interrupt arrives while a cell is running, the kernel SHALL abort `jupyter.signal`
  (an `AbortSignal` created fresh for each cell), AND SHALL send `SIGINT` to every descendant process of
  the runtime that was started after that cell began, but not to the runtime itself, and not to processes
  an earlier cell started (such as a port-forward). IF the kernel could not list the descendants present
  when the cell began, THEN it SHALL send SIGINT to no descendant and SHALL say why on stderr.
  (R-C-1, Deno-compat review N10, re-review R3)
- BUNK-038: WHEN an interrupt arrives while a cell is awaiting, the kernel SHALL complete the cell with
  `ename` `Interrupted` (`INTERRUPT_ENAME`, as on the other targets). Output the cell's code writes afterwards SHALL be delivered per BUNK-026.
  (R-C-1, R-H-1)
- BUNK-039: IF a cell is still running synchronously `INTERRUPT_GRACE_MS` after an interrupt, THEN the
  kernel SHALL kill the runtime's process group, and SHALL recover per BUNK-018..BUNK-023 with `reason`
  `interrupt`. (R-H-3)
  WHILE no cell is running, IF an interrupt arrives and the runtime does not answer within
  `INTERRUPT_GRACE_MS` (for example a timer keeps it busy), THEN the kernel SHALL recover the same way.

## Supply chain

- BUNK-040: The kernel SHALL launch Bun with auto-install disabled, so that importing a package that is not
  installed fails with an error naming the package. Bun SHALL NOT fetch it from a registry. An explicit
  `npm:` import, which the kernel installs with `bun add --exact`, is a requested install and is not
  covered by this requirement. (deps audit, HIGH)

## Added after design review

- BUNK-041: IF restoring a checkpoint into a new runtime fails or kills that runtime, THEN the kernel SHALL
  start one clean runtime without restoring, SHALL report every binding as lost in the BUNK-021 notice
  (naming the restore failure), and SHALL NOT attempt that restore again. (review H5)
  A runtime that dies after a restore while no cell is running, before any cell has completed on it,
  SHALL count as a failed restore. A death while a cell runs SHALL be handled per BUNK-019 and SHALL NOT
  make the restored checkpoint unrestorable.
- BUNK-042: WHEN an interrupt arrives after the runtime has started taking a checkpoint, the kernel SHALL:
  - before the cell: not run the cell, complete it with `ename` `Interrupted`, and not treat it as a failed
    cell for rollback;
  - after the cell: keep the cell's own status, and record the post-cell checkpoint as not taken.

  For that first interrupt it SHALL NOT kill the runtime. IF a second interrupt arrives, or
  `INTERRUPT_GRACE_MS` passes after the first without the checkpoint finishing, THEN the kernel SHALL
  recover per BUNK-039. An interrupt that arrives before the runtime has started the checkpoint SHALL be
  handled as an ordinary interrupt. (review H6, re-review H-1, M2)
- BUNK-043: IF the runtime dies while a post-cell checkpoint is being taken for a cell that completed `ok`,
  THEN the kernel SHALL reply `ok` for that cell. The BUNK-021 notice SHALL then say that the state was
  restored to before that cell, because its post-cell checkpoint was not complete. (review M7)

## Known limits (documented, not fixed)

- A `bun` process that a cell starts itself (for example `Bun.$\`bun run x\``) uses Bun's own auto-install
  settings. BUNK-040 covers only the runtime the kernel launches.
- Cells are trusted code. The kernel resists accidental interference with its internals, but a cell
  written to subvert the kernel (for example by rewriting `node:fs` before the kernel captured it) is out
  of scope.

- Killing the runtime's process group (BUNK-023, BUNK-039) also kills background processes a cell
  started, such as port-forwards. Descendant SIGINT (BUNK-037) is sent only while a cell is running.
  The runtime runs in its own session, so its processes have no controlling terminal. That is already
  true of kernels started by Jupyter.

- Checkpoints never roll back the outside world. Rolling back can make bindings disagree with reality.
  `keep` (BUNK-014) is the escape hatch for progress trackers.
- Live references (functions, classes, class instances with methods, clients, sockets, promises,
  timers, imported modules) survive only while the runtime is alive. Rolling back a live reference does
  not undo mutations made through it.
- Deep copies are made only of plain data, all the way down: plain objects and arrays, `null`-prototype
  objects, and exact built-in `Map`, `Set`, `Date`, `RegExp`, `ArrayBuffer`, typed arrays and boxed
  primitives. Any other value is `reference-only`: class instances, `Error`s, Buffers, and containers
  holding any of these. After a runtime death such a value is lost rather than restored as a broken copy.
- `reference-only` values, including bindings too large to copy, stay in runtime memory until their
  checkpoint is evicted.
- Output from grandchild processes and un-awaited native writers carries no async context. If it arrives
  while idle, it is attributed to the last cell that ran; if it arrives during a later cell, to that cell.
- After an interrupt, SIGINT to a cell's subprocess may free the cell before `INTERRUPT_GRACE_MS`, or the
  runtime may be killed and restored (BUNK-039). Either outcome is allowed.
- Restored values are copies, so identity between two bindings that shared an object before is not kept.
  Values with symbol-keyed properties and frozen, sealed or non-extensible objects are `reference-only`,
  because a copy would drop those properties or that integrity. A restored `RegExp` starts at `lastIndex` 0.
- Changes that silent requests, comms or timers make to bindings after the newest checkpoint are lost if
  the runtime dies, and the BUNK-021 notice does not name them. If a cell's post-cell checkpoint was not
  taken, a death while idle restores the state from before that cell (BUNK-020).
- Deep copies hold the values of secrets in host memory. Nothing is written to disk.
- A cell that ignores `jupyter.signal` and does not use a subprocess keeps running after an interrupt
  until it next yields.
- Out of scope: other runtimes; a `Deno` namespace and `https:`/`jsr:` imports on Bun (needed to run the
  existing Deno Jupyter notebooks unchanged; follow-up); reply routing when a frontend reconnects mid-cell (R-M-10);
  AUDITFIX-006..012.

## Named constants

| Constant | Value | Why |
|---|---|---|
| `CHECKPOINT_KEEP` | 3 | Enough to step back past one failed retry |
| `CHECKPOINT_BINDING_MAX_BYTES` | 64 MiB | Above this a binding is reference-only |
| `CHECKPOINT_TOTAL_MAX_BYTES` | 512 MiB | Host memory bound |
| `LATE_OUTPUT_MAX_BYTES` | 1 MiB | Held for the next cell |
| `INTERRUPT_GRACE_MS` | existing value in src/bun-target.ts | Unchanged |

## Acceptance criteria

Each is checked by a command, and each must exit 0.

1. Every BUNK id is named by at least one test:
   `make spec-coverage` lists each id with the test that names it, and exits non-zero if any id has none.
2. `make check` passes (type check).
3. `make test` passes with 0 failures on this machine. That needs the baseline test bugs fixed:
   - test/target-start.test.ts pid race;
   - test/usage.test.ts wall-clock CPU threshold;
   - test/kernelspec.test.ts `rmSync` of a symlink on Node 25.
4. `make e2e RUNTIME=bun` passes (the existing Python conformance suite on Bun).
5. `make e2e-robust` passes. It is a new black-box suite: pytest plus pinned `jupyter_client`, a fresh
   kernel per test, and cleanup on failure. It covers BUNK-001..043 over real ZMQ against the installed
   `cdp-bun` kernelspec.
6. No new test asserts on wall-clock duration, or uses a fixed sleep to order events. Tests wait on an
   observable marker instead.
7. docs: `docs/IMPLEMENTATION.md` exists and is current. `docs/integration-bun.md` and
   `docs/known-gaps.md` describe checkpoints, rollback and the known limits above. CHANGELOG has an
   Unreleased entry.
