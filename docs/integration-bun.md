# Bun

Bun runs JavaScript on JavaScriptCore, not V8, and its `--inspect` speaks
the WebKit Inspector Protocol instead of CDP. That protocol lacks the
three things the [Node and Deno](integration-cdp.md) integration is built
on: `replMode` (top-level `await` and re-declarable `let`/`const`),
`Runtime.addBinding` (messages from the target), and
`Runtime.terminateExecution` (interrupts). So the Bun target doesn't use an
inspector at all. The host and Bun exchange JSON lines over a private
pipe, and cells are evaluated inside Bun by a small evaluator.

The code is in `src/bun-target.ts` (the host side, `BunTarget`),
`runtime/bun-channel.mjs` (the pipe, in Bun) and `runtime/evaluator.mjs`
(the evaluator, shared with [workerd and celld](integration-workers.md)).
For what all runtimes share, start with
[Runtime integrations](integrations.md).

![The host's BunTarget writes requests to Bun on a pipe at file descriptor 3 and reads replies and iopub messages from it. Bun's stdout and stderr are separate pipes carrying barrier markers, and prompt() replies go to Bun's stdin. Inside Bun, bun-channel.mjs passes requests to evaluator.mjs, which runs cells as global code; bootstrap.mjs installs the shared __cdpk shim.](images/integrations/bun-target.svg)

## Launch

```sh
bun --no-install runtime/bootstrap.mjs
```

The host spawns this with four pipes: stdin, stdout, stderr, and a fourth
on file descriptor 3, which becomes the channel. The one flag is
`--no-install`: Bun doesn't auto-install a bare import, so importing a
package that isn't installed fails with an error naming it instead of
fetching it from a registry. Bun reads the notebook directory's
`bunfig.toml` and `package.json` on its own. The process is spawned
detached, in its own process group, so the host can stop everything the
runtime started. An `npm:` import is a requested install and still works
(`bun add --exact`). A `bun` that a cell starts itself uses Bun's own
settings.

`bootstrap.mjs` is the same entry module Node and Deno load. It detects
Bun (`globalThis.Bun`), sets up the shared `__cdpk` shim and `jupyter`
namespace, then starts the channel and sends
`{ "kind": "ready", "versions": { ... } }`. The host waits for that line
before running the first cell. Anything Bun prints to stderr before that
line is held back, then passed on; if Bun exits instead, it goes into the
launch error, since it's usually the reason.

The channel has no port and no URL: only the host holds the other end of
fd 3, so nothing else on the machine can reach the target. After a startup
handshake every frame carries a per-session nonce, which is also in the
barrier markers on stdout and stderr, so cell output that looks like a
marker can't stall or misroute anything. `console.*` and
`process.stdout/stderr.write` go over fd 3 as ordered messages; the pipes
carry only native writers (`Bun.write(Bun.stdout)`, `Bun.$`) and output
inherited by child processes. The runtime captures the builtins it needs
(`runtime/primordials.mjs`) before any cell runs, so a cell that declares
`Buffer`, `process`, `console` or `JSON` doesn't break replies.

## The channel

Each line on fd 3 is one JSON object. The host sends requests:

```json
{ "id": 7, "op": "eval", "code": "var x;\n(async () => { ... })()" }
```

Bun answers each with a reply carrying the same `id`, in whatever order
they finish:

```json
{ "kind": "reply", "id": 7, "result": { "type": "object", "objectId": "h3" } }
```

or, if handling the request threw, `{ "kind": "reply", "id": 7, "failure": "<stack>" }`.
Between replies, `display()` and the other display functions send
`{ "kind": "iopub", ... }` and `{ "kind": "input_request", ... }` lines,
the same messages Node and Deno send as records on stdout.

The requests mirror the CDP calls the kernel makes of the other targets:

| `op` | Does | CDP equivalent |
|---|---|---|
| `eval` | Runs a transformed cell | `Runtime.evaluate` |
| `broadcast` | Formats a result handle as `execute_result` | `callFunctionOn(__cdpk.broadcastResult)` |
| `describe` | Name, message and stack of an error handle | `callFunctionOn(__cdpk.describeError)` |
| `comm` | Delivers a frontend comm message | `callFunctionOn(__cdpk.commDispatch)` |
| `props` | Property names for completion | `Runtime.getProperties` |
| `inspect` | Text for Shift+Tab | `callFunctionOn(__cdpk.describeForInspect)` |
| `barrier` | Writes a barrier marker, returns its number | `Runtime.evaluate(__cdpk.barrier())` |
| `ping` | Answers at once | none; used by interrupts |
| `abort` | Aborts `jupyter.signal` | `callFunctionOn(__cdpk.abortSignal)` |

Bun writes to fd 3 synchronously (`fs.writeSync`, retrying on `EAGAIN`),
as Node and Deno write their records. That keeps a message's position relative to the
`console.log` calls around it, which the barrier markers depend on.

stdout and stderr are written the same way. Once `process.stdout` exists,
Bun makes the pipes non-blocking and queues output that doesn't fit for its
event loop, which `prompt()`'s blocking read of stdin would stop, so the
bootstrap replaces `process.stdout.write` and `process.stderr.write` with
synchronous writes and `console` with Node's `Console` over them. Console
output on Bun is therefore formatted as on Node.

When the host goes away, fd 3 reaches end-of-file and Bun exits, so a
crashed kernel leaves no orphan behind.

## Handles instead of object ids

CDP returns a value as a `RemoteObject` with an `objectId` that later calls
can refer to. The evaluator imitates this: after an `eval`, it stores the
result (or the thrown error) in a map under a handle such as `h3` and
returns `{ type, objectId: "h3" }`. A later `broadcast` or `describe`
request names the handle, and the evaluator takes the value out of the
map. The map is cleared at the start of each `eval`, so values don't pile
up across cells. With the same shapes as CDP, `src/kernel-core.ts` treats a Bun
target exactly like a Node one.

## Running a cell without replMode

Without `replMode`, the evaluator runs cells as global code with an
indirect `eval`. That brings two problems: global code can't use top-level
`await`, and a `let` or `const` in one `eval` isn't visible to the next.
The host's `transformCellForEval` (in `src/transform.ts`) solves both with
the technique tslab and IJavascript use. It declares every top-level name
with `var` in the outer script, which makes it a property of `globalThis`,
and runs the cell's statements in an async function where those
declarations become assignments:

```ts
// The cell
const { a } = await load();
class K {}
a + 1
```

```js
// What the evaluator runs
var a, K; (async () => { 'use strict';
({ a } = await load());
K = class K {};
return [a + 1];
})()
```

So:

- **Top-level `await` works**, inside the async function.
- **Later cells see earlier declarations**, as globals. So do closures
  created in the cell, because they close over the same global binding.
- **Re-running a cell works**: `var` can be declared again.
- **The last expression is the cell's value**: it becomes
  `return [value]`. The one-element box stops the async function from
  awaiting a promise value, so a cell ending in a promise shows the promise,
  as in Deno.
- **Functions keep their hoisting** and are copied to `globalThis` on
  entry.
- **The cell starts on line 2** of the script, as after the one-line
  prelude on Node and Deno. On every target a stack trace's line number
  is one more than the line in the cell as esbuild compiled it (which
  mostly keeps the cell's lines). The traceback of a cell's error maps it
  back to the cell's own line. A stack read in code (`err.stack`, or an
  error a timer throws later) names the cell's script
  `$cdpk$cell-<hash>.ts` and is not remapped.

The difference from Node and Deno is that `const` doesn't stay constant
across cells, and these names are global properties rather than lexical
bindings. `lexicalNames()` returns nothing for Bun; completion finds the
names on `globalThis` instead.

Imports are rewritten by acorn as on every target (see
[Cells and module loading](architecture.md#cells-and-module-loading)) and
go through `__cdpk.import`. On Bun that resolves:

- `npm:` and `jsr:` specifiers with the same helpers the Node hooks use,
  installing with `bun add` into `~/.cache/cdp-kernel/bun`.
- Relative paths and URL schemes (`node:`, `bun:`, `file:`) against the
  notebook's directory.
- Bare package names with `Bun.resolveSync` from the notebook's directory,
  so its `node_modules` supplies them. A package that isn't installed fails
(`--no-install`).

Bun transpiles any TypeScript file a cell imports itself, `enum` included.

## Output ordering

stdout and stderr are ordinary pipes, as on Node and Deno, and fd 3 plays
the part of Node's and Deno's stdout records. So the Bun target uses the same barrier markers and
the same `PipeDemux` and `Gates` classes from `src/target.ts`. See
[Output ordering](integrations.md#output-ordering).

`prompt()` works as on Node: the target sends an `input_request` over fd 3
and blocks on a read of stdin until the host writes the reply.

## Completion and inspection

V8's `throwOnSideEffect` has no equivalent here, so the evaluator avoids
running user code another way. For `obj.<Tab>` and Shift+Tab it resolves a
dotted path such as `a.b.c` one property at a time with
`Object.getOwnPropertyDescriptor`, walking up prototypes, and stops at an
accessor instead of calling it (`resolvePath` in `runtime/introspect.mjs`).
For an expression that isn't a plain path the runtime returns nothing, and
only the kernel's language service, which reads types rather than values,
completes it ([Typed completion](architecture.md#typed-completion-and-inspection)).

## Checkpoints and rollback

The kernel keeps the bindings from just before each Jupyter notebook cell
and lets a cell put them back. This is
on by default; `--no-checkpoints` (below) turns it off.

Before each cell that gets an execution count, and again after it, the
runtime records every top-level binding the notebook declared or assigned
(a declaration, or a replaced global such as `const fetch = ...`):

- **Plain data** is deep-copied: plain objects and arrays, `null`-prototype
  objects, and `Map`, `Set`, `Date`, `RegExp`, `ArrayBuffer`, typed arrays
  and boxed primitives. A copy never silently drops a property: a value
  with a non-enumerable own property, a named property (an expando) on a
  `Date`, `RegExp`, boxed primitive, typed array, `ArrayBuffer` or
  `DataView`, or an accessor on any built-in is reference-only instead
  (enumerable expandos on `Map`, `Set` and arrays are copied). The copy is held in the kernel host's memory, never
  on disk, and is complete before the cell's first statement runs, so it
  survives the runtime dying. It holds the value of any secret in a binding.
- **Everything else is reference-only**: the checkpoint holds the live
  object. That covers functions, classes, class instances, `Error`s,
  Buffers, clients, sockets, promises, timers, imported modules, values
  holding any of these, frozen or sealed objects, values with symbol keys
  or accessor properties, and bindings too large to copy (over 64 MiB, or
  over a quarter of the 512 MiB total). A reference-only value is lost if
  the runtime dies, and stays in memory until its checkpoint is dropped.

The kernel keeps the newest 3 checkpoints, plus the newest, the newest
pre-cell one and the pre-cell one of the most recent failed cell, within
512 MiB of copies (oldest dropped first). Taking a checkpoint doesn't run
user code or change a binding. Restarting the kernel from the frontend
discards them all.

### When a cell fails

If a cell fails and the runtime is still alive, its bindings stay as the
cell left them, and the cell's stderr gets a notice before the reply:

```
[cdp-kernel] cell [4] failed. Added: client, rows. Changed since before it ran: count.
Run `await jupyter.rollback()` to restore the bindings from before cell [4] (the outside world is not rolled back).
```

### `jupyter.rollback`

```ts
await jupyter.rollback();                       // before the most recent failed cell
await jupyter.rollback({ to: 4 });              // before cell [4]
await jupyter.rollback({ keep: ["progress"] }); // leave these bindings as they are
```

It restores the pre-cell checkpoint: bindings added since are deleted, plain
data is assigned as a fresh copy, and reference-only values are reassigned
as the same live object, so mutations made through them are not undone.
Bindings the calling cell itself declares are assigned the checkpoint's
value, or `undefined` if it has none. Run the failed cell again afterwards
and it sees exactly those bindings; re-declaring a `const`, `let` or
`class` is fine.

When the rollback succeeds, the calling cell's own pre-cell checkpoint is
replaced with a checkpoint of the restored bindings. A retry cell that
starts with `await jupyter.rollback(); ...` and fails again therefore
restores the same clean state next time, and work done before the call is
not repeated. If the replacement fails, a stderr line says so and the
rollback still stands.

After a runtime death, rolling back to a checkpoint taken by an earlier
runtime restores its deep copies. Its reference-only bindings are reported
in `lost` (the live reference died with an earlier runtime) and
left unchanged; the call doesn't throw.

The call returns a report: `restored` (names written back), `removed`
(names deleted), `referenceOnly` (restored names that are live references),
`kept` (left alone by `keep`), `cleared` (declared by the calling cell and
set to `undefined`), `blocked` (`{ name, reason }` entries for a binding that
can't be assigned or deleted, for example a non-configurable one, with the
real error text; left unchanged while the rest are restored) and `lost`
(names that could not be restored, left unchanged).

It throws, changing nothing, when checkpoints are off, when no failed cell
has a kept checkpoint, when `to` isn't kept (the error names the counts
that are), or when a copy can't be deserialized (the error says to pass
`keep: [...]` for it). When only an older failed cell has a kept
checkpoint, the error says so and suggests `to`.

Checkpoints don't roll back the outside world, so a rolled-back binding can
disagree with reality (a resource created before the failure still exists).
`keep` is the way to preserve progress trackers.

### `jupyter.checkpoints`

`await jupyter.checkpoints()` lists the kept checkpoints, oldest first:
`count` (the cell's execution count), `phase` (`"pre"` or `"post"`),
`failed`, `names`, `referenceOnly` and `bytes` (of the copies). Use it to
pick a `to`. A cell is failed when it threw, was killed by an interrupt
while it ran (a busy cell), or its runtime died while it ran or during its
pre-cell checkpoint. An interrupt before the cell started doesn't count.

### `--no-checkpoints`

`cdp-kernel install --runtime bun --no-checkpoints` installs a separate
kernelspec whose display name ends with " (no checkpoints)". The kernel
takes no checkpoints and `jupyter.rollback()` throws an error saying they
are off. The flag is refused for any other runtime.

## When Bun stops

The kernel starts a new Bun and restores the state when Bun exits or is
killed (`process.exit()`, a crash, a signal, or an interrupt of a busy
cell). Everything Bun wrote to stdout and stderr before it died is
published first, and the whole process group is killed, so port-forwards
and other background processes a cell started die too.

If a cell was running, its reply has status `error` and ename
`RuntimeExited`, naming the exit code or signal (`Interrupted` when an
interrupt caused it). The stderr note says it will restart (for a busy
cell: `[cdp-kernel] bun was busy and can't be interrupted in place, so it
was stopped; it restarts on the next cell, which says what state it
restored`), and its metadata is
`cdp_kernel: { runtime_exited: true, reason, runtime }`.

The new Bun is given the deep-copied bindings from the pre-cell checkpoint
of the cell that was running, or from the newest checkpoint if none was.
A binding that can't be restored doesn't stop the others. The first
non-silent cell that runs afterwards starts with a stderr notice, before its
code:

```
[cdp-kernel] bun stopped (exit); restored 3 bindings from before cell [4]: a, b, c
Lost (re-run the cell that made them): client (cell [2])
```

The stream message carries
`cdp_kernel: { state_reset: true, reason, runtime, restored: [...], lost: [...] }`
(`reason` is `"interrupt"` or `"exit"`; `lost` entries are `{ name, cell }`).
Reference-only values are lost, each named with the cell that last assigned
it. Restored values are copies: two bindings that shared an object no longer
do, and a restored `RegExp` starts at `lastIndex` 0.

If a cell completed `ok` but Bun died while its post-cell checkpoint was
being taken, the reply is still `ok`, and the notice says the state is from
before that cell. If restoring fails, or the new Bun dies while idle after the restore and
before any cell has completed on it, one clean Bun starts without a restore,
the notice lists every binding as lost with the failure, and the restore
isn't tried again. A death while a cell runs on the restored Bun is handled
as above and doesn't make the checkpoint unrestorable, so re-running a
crashing cell after a restore keeps the data. Changes that silent requests,
comms or timers made after the newest checkpoint are lost, and the notice
doesn't name them.

## Interrupts

An interrupt does these in order:

1. It aborts [`jupyter.signal`](jupyter-api.md#stopping-on-interrupt-jupyter-signal)
   (a new `AbortSignal` for each cell), so code that watches it can stop.
2. It sends `SIGINT` to the processes Bun started after the interrupted cell
   began, never to Bun itself and never to processes an earlier cell started
   (a port-forward, say), so a subprocess the cell is waiting on (`Bun.$`,
   `Bun.spawn`) stops. This happens only while a cell is running.
3. It tells the two cases apart with a `ping`:
   - **The cell is waiting** (on a timer, a fetch, a promise, a subprocess).
     Bun's event loop is free, so the ping is answered at once. The cell
     ends with ename `Interrupted`. Bun and every global stay as they are.
     Whatever the cell started keeps running.
   - **The cell is busy** (`while (true) {}`). If it's still running
     `INTERRUPT_GRACE_MS` (500 ms) after the interrupt, the host kills Bun's
     process group and recovers as in [When Bun stops](#when-bun-stops), with
     reason `interrupt`: a new Bun with the state restored. The same
     recovery applies when no cell is running and Bun doesn't answer within
     that time.

An interrupt that frees a cell's subprocess may end the cell before the
500 ms; either outcome is allowed. A cell that ignores `jupyter.signal` and
uses no subprocess keeps running after an interrupt until it next yields.

An interrupt that arrives while a checkpoint is being taken doesn't kill
Bun the first time. Before the cell, the cell doesn't run and ends with
`Interrupted`, and doesn't count as a failed cell for `rollback()` (a busy
cell killed by an interrupt does). After
the cell, the cell keeps its own status and its post-cell checkpoint is
recorded as not taken. A second interrupt, or 500 ms without the checkpoint
finishing, recovers as above.

### Late output

Output a cell's code writes after its reply (a timer, an un-awaited promise,
a cell that was interrupted) is published under the cell that wrote it, and
also at the start of the next cell that runs, under a line naming the
execution count it came from. Up to 1 MiB is held for the next cell; the
kernel says how many bytes it dropped beyond that. An uncaught exception
after its cell completed, from an earlier cell's timer, or an unhandled
rejection with no cell running, is delivered this way and doesn't stop Bun;
one raised by the running cell's code fails that cell. Output that
carries no cell (a subprocess writing while Bun is idle, or during a
silent, complete, inspect or comm request) is held and replayed at the
start of the next non-silent cell under `[cdp-kernel] output from an
unknown cell:`. It is also shown at once under the last non-silent cell,
never only under a silent, comm or inspect request. A request's own
JavaScript output stays with that request.

See [Interrupts](integrations.md#interrupts) for a diagram.

## Deno compatibility mode

Compat mode runs existing `deno jupyter` notebooks on Bun without editing the
notebooks or their helper modules when they use supported features. It is off
by default. Outside compat mode, the Bun kernel behaves as described above.

### Enable it

```sh
cdp-kernel kernel --runtime bun --deno-compat --conn FILE
cdp-kernel install --runtime bun --as-deno [--force] [--allow-untested-bun]
cdp-kernel uninstall --as-deno
```

`install --as-deno` writes a kernelspec named `deno` (language `typescript`)
that starts Bun in compat mode, so a notebook whose metadata names the `deno`
kernelspec opens on Bun.

- If a `deno` kernelspec already exists, the install refuses and names its
  path. `--force` replaces it.
- The replaced kernelspec is saved under
  `<jupyter data dir>/cdp-kernel/replaced-kernelspecs/deno/`, outside
  `kernels/`, so Jupyter doesn't list it. An existing saved copy is never
  overwritten, and a kernelspec that is already ours isn't saved. If a saved
  copy exists and the current `deno` kernelspec is not ours (for example after
  `deno jupyter --install`), even `--force` refuses (exit 2) and names both
  paths; run `uninstall --as-deno` or move one away. An unreadable `deno`
  directory counts as an existing kernelspec.
- Any install whose kernelspec name is `deno` (`--as-deno`, or `--name deno`
  with any runtime) takes the same refuse, `--force`, save and restore path.
- `uninstall --as-deno`, `uninstall deno` and `uninstall --all` put the saved
  one back (checked first, copied to a temporary sibling, then renamed into
  place) and only then remove ours. If the saved copy can't be restored, ours
  stays and the command exits non-zero naming the cause. If the original path
  now holds a different kernelspec, the saved copy stays and its path is
  printed.
- If the replaced kernelspec started Deno through a version-manager shim, the
  install warns, because the environment differs (see
  [Known gaps](known-gaps.md)).

### Bun version

Compat mode is tested on one Bun version (1.4.5). If the runtime's Bun is
another version, the kernel doesn't start it and the error names both
versions. The check runs before every runtime start (launch, restart after an
interrupt, respawn), and again on the Bun version the runtime reports when it
is ready. `--allow-untested-bun` (on `kernel` and `install`) starts it anyway.

### What works

- **Import maps.** `imports` and `scopes` of the nearest `deno.json` or
  `deno.jsonc` at or above the notebook's directory apply to cells and to the
  modules they load, before Bun's own resolution.
- **`https:` imports.** Fetched, cached on disk and loaded as TypeScript or
  JavaScript by media type. The cache is `~/.cache/cdp-kernel/deno`, or
  `$XDG_CACHE_HOME/cdp-kernel/deno`, or `CDPK_DENO_CACHE_DIR`. A cached module
  loads with no network. A module that isn't cached and can't be fetched fails
  its cell with an error naming the URL; the kernel stays usable. Deno's own
  cache isn't read.
- **Lockfile.** A hash in `deno.lock` is checked and a mismatch fails the
  import naming the URL. The lockfile is never written. If it can't be
  parsed, every remote import fails, naming the lockfile.
- **`jsr:`.** Loaded from jsr.io at the version the lockfile pins, else the
  highest version matching the range.
- **`npm:`.** Installed at the exact versions the lockfile pins, for the
  package and everything it depends on, including nested overrides. Package
  scripts never run.
- **JSON imports** with `with { type: "json" }`.
- **`Deno` namespace.** Supported members behave as in Deno,
  including `Deno.errors.*`. Any other member exists as a stub that throws an
  error naming the member and saying it isn't supported on the Bun kernel.
  Also provided: `Deno.jupyter` (`display`, `broadcast`, `md`, `html`),
  `confirm()` and `prompt()` (they ask the frontend), `Deno.Command` (its
  processes belong to the runtime, so interrupts and process-group cleanup
  apply) and `Deno.exit`.

### Environment

- `.env` files and a project `bunfig.toml` aren't loaded.
- The environment is the kernel's own. The kernel adds and removes nothing,
  for `Deno.env` and for child processes.
- `process.argv` and `Deno.args` carry no kernel arguments.
- `process.env.NODE_ENV` is whatever the environment holds.

### Check a collection of Jupyter notebooks

All of these read notebooks and never run a cell or evaluate a module.

| Command | Does |
|---|---|
| `make deno-corpus-scan CORPUS=<dir>` | Lists every `Deno` member, import scheme or global the kernel doesn't support. Exits non-zero if there is one. |
| `make deno-prefetch CORPUS=<dir>` | Fills the module cache for every remote module the corpus needs, then loads every graph offline. After it, the corpus works with no network. |
| `make deno-corpus-check CORPUS=<dir>` | Resolves and transpiles every import of every distinct notebook. Prints `FAIL` for what the kernel can't load and `DEFECT` for problems that fail on Deno 2.1.10 too; defects are listed, not counted. |
| `make deno-online-dax` | Opt-in, uses the network: runs the dax forms against the real packages on the compat kernel and on Deno. |

Requirements and design:
[deno-compat-requirements.md](specs/deno-compat-requirements.md),
[deno-compat-design.md](specs/deno-compat-design.md). Limits:
[Known gaps](known-gaps.md#deno-compatibility-on-bun).

## No debugger

JupyterLab's debugger needs V8's `Debugger` domain, which only the CDP
targets expose, so the Bun kernelspec doesn't advertise one.
