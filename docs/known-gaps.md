# Known gaps

- Widgets are [anywidget](https://github.com/manzt/anywidget)-style (`jupyter.widget`). The classic ipywidgets
  controls (sliders, dropdowns) are Python classes, so they're not available.
- Typed completion and inspection
  ([Inspection and completion](notebooks.md#inspection-completion-and-history))
  have limits:
  - the first request after the kernel starts (or after 10 idle minutes)
    is answered from runtime values only, while the language service
    loads;
  - TypeScript isn't part of the package: the first use downloads it once
    (offline, completion is untyped until it can), see
    [TypeScript for typed completion](install.md#typescript-for-typed-completion);
  - the language service knows only what cells declare: a property added
    at runtime or a global set by a library is still completed, from the
    runtime, but has no type;
  - a cell that ran is taken as declared even if it threw part way, and a
    name it declared keeps its type after `delete`;
  - imports in the cell being edited have no types until it runs, and an
    `npm:` package without its own declarations has none (`@types/...`
    packages aren't fetched for it);
  - on Deno, `node:` imports are untyped, and on the `--deno-compat` Node
    kernel, `Deno` is untyped;
  - a kernel run from JSR doesn't type `jupyter`.

  Where the runtime answers alone on Bun, workerd and celld, a getter on
  the path is reported but not called, and completion works only on a
  plain dotted path (`a.b.c`). History is kept for the current kernel
  session only.
- The debugger is for Node and Deno targets only. Breakpoints are per line,
  conditional breakpoints and logpoints aren't supported, variables can't be
  set from the debugger, and "copy to globals" isn't offered.
- Under [Ganymede](https://ganymede-server.com/docs/install), the
  Python-free Jupyter server, notebooks behave as under `jupyter lab`,
  with Ganymede's own
  [known gaps](https://github.com/tlockney/ganymede/blob/main/docs/known-gaps.md).
  The ones a cdp-kernel user meets:
  - No export to HTML or PDF.
  - Ganymede ships a Windows binary, but cdp-kernel doesn't support
    Windows yet ([#32](https://github.com/tlockney/cdp-kernel/issues/32)),
    so this setup is Linux and macOS only.

  JupyterLab's visual debugger works over Ganymede: breakpoints, the call
  stack and variables were checked on a Node kernel with Ganymede 0.2.0
  and JupyterLab 4.6.4. A Deno kernel's debugger hasn't been tried under
  Ganymede.
- `npm:` on Node, Bun, workerd and celld:
  - one npm alias per `name@range` (or exact version, when locked);
  - the cache is shared by every notebook, so peer dependencies resolve by
    real name from it;
  - a project's own `package.json` doesn't decide an `npm:` import's version
    (bare imports do use its `node_modules`).
- Cells run without a type check, as in Deno's REPL: a type error doesn't
  stop a cell. Type errors show in a frontend that asks the kernel for
  them ([Type errors for frontends](notebooks.md#type-errors-for-frontends)),
  or in an editor that type-checks the cells ([Editor types](editor-types.md)).
- Results are formatted by each runtime's own inspector: `util.inspect` on
  Node, Bun, workerd and celld, and `Deno.inspect` on Deno. On a fixture of
  30 typical values, 23 format identically on Node and Deno. The rest
  differ in two ways, and on Node 22 in a third:
  - strings are quoted `'…'` on Node and `"…"` on Deno, wherever they
    appear;
  - a displayed `Error`'s stack also lists Node's own module-loader frames;
  - on Node 22, symbol keys are bracketed: `{ [Symbol(k)]: 1 }` where
    Node 24+ and Deno show `{ Symbol(k): 1 }`.

  That's deliberate: each runtime's users see the format they expect, and
  Node's inspector has no quote-style option, short of porting Deno's
  formatter. `test/formatting.test.ts` runs both runtimes on the fixture
  and fails if a new kind of difference appears
  ([#17](https://github.com/tlockney/cdp-kernel/issues/17)).
- WebGPU texture and buffer display is dropped.
- The `--deno-compat` namespace on Node (`cdp-node-deno`) is partial: it
  covers `Deno.jupyter`, `Deno.env`, and Deno's basic file and process
  functions. Other members (`Deno.serve`, `Deno.Command`, `Deno.open`, …)
  are `undefined` rather than throwing a clear error
  ([#172](https://github.com/tlockney/cdp-kernel/issues/172)), and
  `Deno.version.deno` is `"0.0.0-cdp-kernel"`.
  [Notebooks written for Deno](jupyter-api.md#notebooks-written-for-deno)
  lists what's there.
- On Bun:
  - Interrupting a busy cell restarts Bun and restores the state from the
    newest checkpoint ([When Bun stops](integration-bun.md#when-bun-stops)).
    An awaiting cell keeps its state without a restart. What isn't restored:
    - Reference-only values: functions, classes, class instances, `Error`s,
      Buffers, clients, sockets, promises, timers, imported modules, frozen
      or sealed objects, values with symbol keys or accessors, and
      anything over 64 MiB. They're listed as lost in the notice.
    - Changes that silent requests, comms or timers made after the newest
      checkpoint.
    - Identity between two bindings that shared an object, and a
      `RegExp`'s `lastIndex`.
  - Checkpoints and `jupyter.rollback()`
    ([Checkpoints and rollback](integration-bun.md#checkpoints-and-rollback)):
    - They never undo anything outside the notebook, so a rolled-back
      binding can disagree with reality; `keep` preserves progress trackers.
    - Rolling back a live reference doesn't undo mutations made through it.
    - Copies of plain data, including secrets, are held in the kernel
      host's memory; nothing is written to disk. Reference-only values stay
      in Bun's memory until their checkpoint is dropped.
    - Only the newest 3 checkpoints (plus the protected ones) are kept.
  - After a death or a busy interrupt, the whole process group is killed,
    including background processes a cell started, such as port-forwards.
  - An interrupt sends `SIGINT` only while a cell is running, and only to
    processes the interrupted cell started, not to ones an earlier cell
    started. A cell that ignores `jupyter.signal` and starts no subprocess
    keeps running until it next yields.
  - Output from grandchild processes carries no cell identity: while idle
    it's held and replayed under "output from an unknown cell" at the
    start of the next non-silent cell, and shown at once under the last
    non-silent cell.
  - Bun is started with `--no-install`, so a bare import of a package that
    isn't installed fails. A `bun` a cell starts itself keeps Bun's own
    auto-install settings.
  - Cells are trusted code: the kernel resists accidental interference, such
    as a cell declaring `Buffer` or `process`, but not a cell written to
    subvert it.
  - A `Deno` namespace and `https:` or `jsr:` imports are available only in
    [compat mode](integration-bun.md#deno-compatibility-mode); see
    [Deno compatibility on Bun](#deno-compatibility-on-bun).
  - Top-level declarations are properties of `globalThis`. A `const` can be
    reassigned, and declaring a global's name (`const fetch = ...`) replaces
    that global rather than shadowing it.
  - Only a trailing expression statement shows a result: `x` does, but
    `if (c) { x }` doesn't.
  - Bun 1.4 can't import a module whose path contains `?`.
  - `--deno-compat` is covered under [Deno compatibility on Bun](#deno-compatibility-on-bun).
- On workerd:
  - All cells share one request, so it never ends. Unlike production
    Workers, there is no per-request CPU or duration limit, and
    `ctx.waitUntil` isn't available in a cell.
  - No `prompt()` or `confirm()` answers: `prompt()` returns `null` and
    `confirm()` returns `false`, as without a stdin channel. `jupyter.image(path)` can't read files; pass the bytes.
  - Each imported module is bundled with its dependencies. Two imports that
    share a dependency each get their own copy.
  - Interrupting a busy cell restarts workerd and loses state.
  - Top-level declarations and results behave as on Bun: declarations are
    `globalThis` properties, and only a trailing expression shows a result.
  - In a Workers project, `main` is bundled with esbuild directly, not with
    wrangler's build. Custom `build` commands, `alias` and module `rules`
    aren't applied.
- On celld, as on workerd, except:
  - Only the binding and compatibility keys of a project's config (and
    Durable Object `migrations`) are copied. `assets`, `triggers` and `containers` aren't, and neither is
    `.dev.vars`. Relative paths inside the copied keys resolve from
    `.celld/cdp-kernel`, not from the project.
  - Interrupting a busy cell restarts celld and loses state.

## Deno compatibility on Bun

For `--deno-compat` and `--as-deno` on the Bun kernel
([Deno compatibility mode](integration-bun.md#deno-compatibility-mode)).

- Deno's permission flags (`--allow-*`) aren't emulated. The kernel runs with
  full permissions, as `deno jupyter` did.
- Remote modules are trusted like any import. The only integrity check is the
  lockfile hash, and only for what the lockfile pins.
- Bun's bundler differs from Deno in small ways:
  - an anonymous `export default function` gets a generated name;
  - top-level `const` becomes `var`, and top-level `this` is `null`;
  - assigning to a `const` is rejected when the module loads, not when the
    line runs;
  - `typeof require` is `"function"`;
  - `__dirname` and `__filename` are injected.
- `import.meta.resolve` in a local module ignores the import map. The scan
  reports each use.
- The environment is the Jupyter server's. A `deno` kernelspec that ran Deno
  through a version-manager shim (mise, for example) saw variables the shim
  adds, such as tool directories at the front of `PATH`. `install --as-deno`
  warns when the replaced kernelspec did.
- An unsupported `Deno` member is a stub that throws, naming the
  member, including `Deno.startTls` and `Deno.permissions.revoke`. Stubs are
  functions, so a library that tests `typeof Deno.x === "function"` takes its
  Deno branch and then hits the stub.
- Deno's own module cache isn't read. The first run on a machine needs the
  network, or `make deno-prefetch`.
- `Deno.Command` with `stdin: "inherit"` gives the child an empty stdin,
  because the runtime's stdin is the kernel's control pipe. `Deno.stdin`
  reads end of file.
- A remote URL that the lockfile doesn't pin (a branch `raw` URL, say) runs
  the content of its first fetch, which is cached and never revalidated.
  `make deno-corpus-check` lists these.
- If a dynamic `import()` or `require` of a module the kernel didn't prepare
  fails, Bun caches the failure until the runtime restarts. This covers a
  non-literal specifier and a literal one whose fetch failed.
- `npm:` pins come from Bun `overrides`, which are keyed by package name.
  A lockfile where several versions of one package each need a different
  version of the same dependency can't be pinned. The kernel logs it at
  install.
- Deno 2.1.10 rejects `assert { type: "json" }` (import assertions); Bun
  accepts it, so such a module loads on Bun. The scan lists each as a corpus
  defect, not a kernel gap.
- An interrupt sends `SIGINT` only to processes that were not running when the
  cell began (BUNK-037). A process that earlier-cell code starts in the
  background while a later cell runs (a respawned port-forward, a comm
  handler's child) is signalled too, and a reused PID that was in the
  snapshot is not.
- Bun resolves Node builtin names before the import map, so a map key such
  as `"util"` can't shadow `node:util`.
- A local `.cjs` file that assigns `module.exports` doesn't load: the loader
  keeps every project file ESM.
- Without a `deno.json`, local modules are served from the loader's own
  namespace, and a bare import inside one (`import x from "pkg"`) doesn't
  resolve.
- `Deno.inspect` quotes strings `'…'` where Deno shows `"…"`, as the
  Bun and Node results do (see the results note above).
- A code cell the kernel's transform cannot parse is a corpus defect in
  `deno-corpus-scan` and `deno-corpus-check`, not a failure. The evidence is a
  probe of nine syntaxes: the kernel rejects only `import x = require()` and a
  top-level `return`, and Deno 2.1.10 rejects both. A syntax Deno accepts and
  the kernel rejects would be hidden in that list.
- `make spec-coverage` credits a test that is skipped only conditionally
  (`{ skip: hasBun() ? false : "…" }`, `@pytest.mark.skipif`, `pytest.skip()` in
  the body). Under `make` Bun and the oracle are present, so those tests run;
  only unconditional skips are not counted.
