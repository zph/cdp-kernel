# Implementation status: Bun target hardening

Status of the Bun target (`cdp-kernel kernel --runtime bun`) after the
robustness work. Behaviour is specified by EARS requirements
BUNK-001..043 in
[specs/bun-kernel-robustness-requirements.md](specs/bun-kernel-robustness-requirements.md);
the design, per-id test list and deviations from it are in
[specs/bun-kernel-robustness-design.md](specs/bun-kernel-robustness-design.md)
(sections 7, 13). User-facing behaviour is in
[integration-bun.md](integration-bun.md).

The kernel must preserve Jupyter notebook output, stay usable after a cell
fails, and let the user resume from the failed cell with the state from just
before it ran.

## What the Bun target does now

Two processes: the kernel host (Node, speaks Jupyter) and the runtime (a
Bun child that runs cells). The runtime is spawned detached, in its own
process group.

- **Channel.** fd 3 carries JSON lines in both directions (`runtime/frames.mjs`,
  shared by host and runtime). A frame may announce a binary payload
  (`"binary": N`) only where the receiver expects one (`BINARY_REPLY_OPS`:
  `checkpoint`). After the `hello` handshake every frame carries a
  per-session nonce, and `reply` frames are checked against it.
  `ready` is accepted once.
- **Output.** `console.*` and `process.stdout/stderr.write` go over fd 3 as
  ordered `stream` messages (BUNK-025). The pipes (fd 1/2) carry only native
  writers and inherited child output, ordered against fd 3 by the barrier
  markers, which now include the nonce so look-alike text can't stall them
  (BUNK-027). The nonce is not in the child environment.
- **Primordials.** `runtime/primordials.mjs` captures the builtins the runtime
  files use (`JSON`, `Promise`, `Map`, `URL`, timers, ...) before any cell
  runs, so a cell that shadows `Buffer`, `process`, `console` and the like
  doesn't break replies. `test/primordials-guard.ts` checks every runtime
  module for free identifiers.
- **Checkpoints** (`runtime/checkpoint.mjs` in the runtime,
  `src/checkpoints.ts` store in the host). Before each non-silent cell and
  after it (runtime alive), the runtime classifies every user binding: plain
  data is deep-copied with `bun:jsc` `serialize` and sent to the host, which
  holds the bytes in memory (never on disk); anything else is a
  `reference-only` live reference. The pre-cell copy is complete in the host
  before the cell's first statement runs. Retention: the newest
  `CHECKPOINT_KEEP` unprotected checkpoints plus the protected ones (newest,
  newest pre-cell, pre-cell of the most recent failed cell), bounded by
  `CHECKPOINT_TOTAL_MAX_BYTES`, oldest first.
- **Failure notice.** A failed cell with the runtime alive gets a stderr
  notice before its reply: names added, changed (and removed), and
  `await jupyter.rollback()`.
- **Rollback.** `jupyter.rollback({to?, keep?})` and `jupyter.checkpoints()`
  are runtime-initiated fd-3 calls answered by the host
  (`checkpointCall` in the bootstrap, `call` in `src/bun-target.ts`).
  `applyRestore` in `runtime/checkpoint.mjs` writes bindings back
  (`atomic` for rollback). Report: restored, removed, cleared, blocked,
  referenceOnly, kept, lost; `blocked` is `{name, reason}[]` with the real
  error text. After success the host replaces the calling cell's pre-cell
  checkpoint with one of the restored bindings (`rebaseCheckpoint` in
  `runtime/bootstrap.mjs`, `#answerRebase` in `src/bun-target.ts`,
  `replacePre` in `src/checkpoints.ts`), so a retry cell restores the same
  state; a failed replacement is a stderr line. After a runtime death,
  copies of an earlier runtime's checkpoint are restored and its live
  references are `lost` ("the live reference died with an earlier
  runtime"). A failed cell includes an interrupt-killed busy cell and a
  runtime that died during its pre-cell checkpoint (BUNK-039, 012).
- **Runtime death.** The exit handler drains the pipes, publishes the bytes
  written before death, rejects pending requests with `RuntimeExited` (or
  `Interrupted` when an interrupt caused it), kills the process group, and
  starts a new runtime. It restores the pre-cell checkpoint of the cell that
  was running, or the newest checkpoint when idle, per binding; a binding
  that fails is reported lost. The first non-silent cell after the restore
  gets the restore notice (`src/kernel-core.ts` `restoreNotice`). If the
  restore fails or kills the new runtime, one clean runtime starts and
  everything is reported lost, and it is not retried (BUNK-041). Only a
  death while idle after a restore, before any cell completed, is a failed
  restore; a death while a cell runs is restored per BUNK-019.
- **Late output** (`src/late-output.ts`). Output written after a cell's reply
  is published under that cell's parent header and held (up to
  `LATE_OUTPUT_MAX_BYTES`) for replay at the start of the next cell, with the
  dropped byte count reported. Late uncaught exceptions and rejections with
  no running cell are late output too (BUNK-031). Output with no cell
  (subprocess writes while idle or during a silent, complete, inspect or comm
  request) is held and replayed at the next non-silent cell under
  `output from an unknown cell:`, and shown at once under the last
  non-silent cell (BUNK-026).
- **Interrupt.** SIGINT goes to the runtime's descendants, never the runtime
  (`src/children.ts`); `jupyter.signal` is aborted; an awaiting cell ends
  with ename `Interrupted`. A cell still busy `INTERRUPT_GRACE_MS` later
  gets the runtime's process group killed and recovered as above, reason
  `interrupt`. An interrupt during a checkpoint is deferred once, then
  escalates (BUNK-042).
- **Errors.** Any thrown value, an uncaught exception or unhandled rejection
  during a cell, and an unformattable result all end the cell with status
  `error` and leave the kernel ready. `stop_on_error` aborts queued requests.
- **Supply chain.** Bun is launched with `--no-install` (BUNK-040). An
  explicit `npm:` import still installs with `bun add --exact`.
- **CLI.** `--no-checkpoints` (Bun only; refused for other runtimes). The
  `-nockpt` kernelspec has the display name suffix " (no checkpoints)".

## Constants

Values from the spec's table: `CHECKPOINT_KEEP` 3,
`CHECKPOINT_BINDING_MAX_BYTES` 64 MiB, `CHECKPOINT_TOTAL_MAX_BYTES` 512 MiB,
`LATE_OUTPUT_MAX_BYTES` 1 MiB, `INTERRUPT_GRACE_MS` 500 (unchanged). A single
checkpoint's copies are capped at `CHECKPOINT_TOTAL_MAX_BYTES / 4`.

## Id ranges, source and tests

| Ids | Topic | Source | Tests |
|---|---|---|---|
| BUNK-001..009, 016 | Checkpoint capture, store, bounds, `--no-checkpoints`, restart discard | `runtime/checkpoint.mjs`, `src/checkpoints.ts`, `src/bun-target.ts` (`beforeCell`/`afterCell`), `src/kernel-core.ts`, `src/main.ts` | `test/checkpointer.test.ts`, `test/checkpoint-store.test.ts`, `test/discard-checkpoints.test.ts`, `test/bun-checkpoint.test.ts`, `test/kernelspec.test.ts`; `test/e2e_robust/test_checkpoints.py` |
| BUNK-010..015, 017 | Failure notice, rollback, re-run | `runtime/display.mjs`, `runtime/checkpoint.mjs` (`applyRestore`), `src/bun-target.ts`, `src/transform.ts` | `test/checkpointer.test.ts`, `test/bun-checkpoint.test.ts`; `test_checkpoints.py` |
| BUNK-018..023, 041, 043 | Runtime death, restore, notice, process group | `src/bun-target.ts`, `src/kernel-core.ts`, `src/target-api.ts` (`RuntimeExited`), `src/children.ts`, `src/target.ts` (`PipeDemux`) | `test/bun-target.test.ts`, `test/bun-checkpoint.test.ts`, `test/children.test.ts`, `test/pipe-demux.test.ts`, `test/state-reset.test.ts`; `test_runtime_death.py` |
| BUNK-024..028 | Output integrity, markers, large output | `runtime/bootstrap.mjs`, `runtime/frames.mjs`, `src/target.ts` | `test/frames.test.ts`, `test/pipe-demux.test.ts`; `test_output.py`, `test_channel_integrity.py` |
| BUNK-026, 031, 038 | Late output | `src/late-output.ts`, `src/kernel-core.ts`, `runtime/evaluator.mjs` | `test/late-output.test.ts`, `test/late-attribution.test.ts`; `test_late_output.py` |
| BUNK-029..036 | Errors, `stop_on_error`, shadowed globals, stdin EPIPE | `runtime/evaluator.mjs`, `runtime/display.mjs`, `runtime/primordials.mjs`, `src/kernel-core.ts`, `src/bun-target.ts` | `test/kernel-core-retry.test.ts`, `test/stop-on-error.test.ts`, `test/primordials.test.ts`, `test/bun-target.test.ts`; `test_errors.py`, `test_primordial_globals.py` |
| BUNK-037..039, 042 | Interrupt, grace escalation, checkpoint interrupt | `src/bun-target.ts`, `src/children.ts`, `src/kernel-core.ts`, `runtime/evaluator.mjs` | `test/children.test.ts`, `test/checkpoint-interrupt.test.ts`; `test_interrupt.py` |
| BUNK-040 | `--no-install` | `src/bun-target.ts` (`bunLaunchCommand`) | `test/bun-target.test.ts`; `test_supply_chain.py` |

The exact test name for each id is in the design doc, section 7. Every test
names its ids; `make spec-coverage` fails if an id has none.

## Deno compatibility on Bun

Behaviour is specified by DENOC-001..022 in
[specs/deno-compat-requirements.md](specs/deno-compat-requirements.md); the
design (section 17 wins) is
[specs/deno-compat-design.md](specs/deno-compat-design.md). User-facing text is
[Deno compatibility mode](integration-bun.md#deno-compatibility-mode). Enabled
only by `--deno-compat` or the `--as-deno` kernelspec (DENOC-020).

| Module | Ids |
|---|---|
| `runtime/deno-import-map.mjs` | DENOC-001 |
| `runtime/deno-remote.mjs` (cache, fetch) | DENOC-002, 006 |
| `runtime/deno-lock.mjs` | DENOC-003, 005 |
| `runtime/deno-jsr.mjs` | DENOC-004 |
| `runtime/deno-loader.mjs`, `deno-loader-setup.mjs` | DENOC-001..007, 019 |
| `runtime/deno-compat.mjs` (the `Deno` shim, `Deno.jupyter`, `confirm`/`prompt`, `Deno.exit`) | DENOC-008, 010, 012, 013, 020 |
| `runtime/deno-command.mjs` | DENOC-008, 011 |
| `runtime/deno-errors.mjs`, `deno-members.mjs` (generated from the oracle) | DENOC-008, 009 |
| `scripts/deno-corpus-scan.mjs`, `deno-corpus-check.mjs`, `deno-corpus-discovery.mjs` | DENOC-016, 017, 019, 021 |
| `scripts/deno-oracle.mjs`, `scripts/deno-members.mjs` | DENOC-018 |
| `src/bun-version.ts` | DENOC-022 |
| `src/main.ts`, kernelspec install | DENOC-015, 020 |

Test layers: unit tests (`test/deno-*.test.ts`); differential tests against the
oracle Deno (`make deno-diff`); tripwires on Bun bundler behaviour
(`test/deno-tripwires.test.ts`); black-box e2e (`make e2e-deno`,
`test/e2e_deno/`); opt-in `make deno-online-dax` (`test/e2e_deno_online/`).

Oracle: Deno 2.1.10, pinned as `DENO_ORACLE_VERSION` in
`scripts/deno-oracle.mjs`. Oracle tests fail, never skip, on another version.
CI installs it and passes the path in `DENO_ORACLE`.

BUNK-037 changed: an interrupt sends `SIGINT` only to descendants started after
the interrupted cell began, not to processes an earlier cell started. The host
snapshots descendant pids when the runtime is ready and after each cell. If that
snapshot failed, an interrupt signals no descendant and says why on stderr; an
interrupt that arrives while the cell waits for the snapshot interrupts the cell
before it is sent (BUNK-038).

Re-review fixes (design section 18): helper modules' bare and `node:` imports are
checked (R1); a rejected `deno.json` fails remote imports instead of running
unlocked (R2); `--name deno` gets the `--as-deno` guard (R4); the Bun version is
re-checked on every runtime start and in `ready` (R5); symlinked notebooks are
followed and listed (R6); `uninstall --as-deno` restores before it removes (R7);
loader fetches time out after `LOADER_FETCH_TIMEOUT_MS` (R8); every installed npm
version must be in the lock (R9); spec-coverage matches whole ids and CI installs
exactly Bun 1.4.5 (R10); prefetch fails on an unfetchable literal dynamic import
(R12).

`make verify` now includes `e2e-deno`, and `make spec-coverage` checks every id
of both specs.

Jupyter notebook compatibility checks:
- The scan exited successfully with no unsupported features reported (DENOC-016).
- The import check and prefetch loaded notebook module graphs without evaluating
  notebook cells (DENOC-017, DENOC-021). Unparseable lockfiles fail closed (DENOC-003).
- An offline re-run loaded every graph that loaded online.

## Running checks

Use the Makefile; each check logs to `.logs/` and prints a pass/fail
summary and the failing lines.

| Command | Does |
|---|---|
| `make help` | List targets |
| `make check` | Type check `src/` and `test/` |
| `make test` | node:test unit and target-level tests |
| `make test-one FILE=test/bun-target.test.ts` | One test file |
| `make spec-coverage` | Every BUNK id must be named by a test |
| `make e2e RUNTIME=bun` | Black-box Jupyter conformance on one runtime |
| `make e2e-all` | Conformance on every runtime variant |
| `make e2e-robust` | Bun robustness e2e (pytest + jupyter_client, real ZMQ); narrow with `ROBUST=test/e2e_robust/test_interrupt.py` |
| `make verify` | Full gate: check, test, spec coverage (both specs), e2e, robustness e2e, Deno-compat e2e |
| `make deno-diff` | Bun-compat `Deno` shim vs the oracle Deno 2.1.10, case by case |
| `make e2e-deno` | Compat kernel vs the oracle `deno jupyter` kernel; narrow with `DENO_E2E=test/e2e_deno/test_env.py` |
| `make deno-corpus-scan`, `deno-corpus-check`, `deno-prefetch` | Corpus verification: `CORPUS=<dir>` |
| `make deno-online-dax` | Opt-in, network: dax on the real packages |
| `make build`, `make soak`, `make install-kernel RUNTIME=bun`, `make run` | Build, soak test, install kernelspec, Jupyter console |

## Status

Done: BUNK-001..043 implemented, each named by at least one test.

Known gaps (user terms in [known-gaps.md](known-gaps.md); spec "Known
limits" has the rest):
- Deep copies cover plain data only; class instances, Errors, Buffers,
  functions, frozen objects, values with symbol keys or accessors,
  non-enumerable own properties, and expandos on Date, RegExp, boxed
  primitives, typed arrays, ArrayBuffer and DataView are reference-only
  and are lost when the runtime dies (BUNK-007).
- Checkpoints don't roll back the outside world.
- Killing the process group also kills background processes a cell started.
- A cell that ignores `jupyter.signal` and uses no subprocess keeps running
  after an interrupt until it next yields.
- Output from grandchild processes carries no async context: while idle it
  is replayed as "from an unknown cell" and shown under the last cell.
- Changes made by silent requests, comms or timers after the newest
  checkpoint are lost on death and not named in the notice.
- A `bun` a cell starts itself uses Bun's own auto-install settings.
- Cells are trusted code; a cell written to subvert the kernel is out of scope.

## TODO

- Reply routing when a frontend reconnects mid-cell (R-M-10) and
  AUDITFIX-006..012 are out of scope.
- The deno conformance suite fails on the base commit with
  `unexpected argument '--inspect-publish-uid'`; this predates this work and
  is not fixed here.

## Spec and code differences

- None for the rollback report: `RollbackReport` now lists `cleared` and `blocked`.
