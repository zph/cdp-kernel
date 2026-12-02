# Changelog

What changed in each release of `@tlockney/cdp-kernel` (npm and JSR).
Issue and pull request numbers refer to
[tlockney/cdp-kernel](https://github.com/tlockney/cdp-kernel).

## Unreleased

- workerd: the kernel keeps trying to reach a starting workerd until the 60 s
  start deadline, instead of giving up after 200 attempts (about 10 s), which
  failed on a loaded machine.
- Bun, Deno compatibility: a `deno.json` that can't be used now fails remote
  imports instead of running without the lockfile; `install --name deno` is
  guarded like `--as-deno`; the Bun version is checked on every runtime start;
  `uninstall --as-deno` restores the saved kernelspec before removing its own;
  remote fetches time out after 60 s; every installed npm version must match the
  lockfile. `deno-corpus-check` checks helper modules' bare and `node:` imports,
  follows symlinked notebooks, and `deno-prefetch` fails on a dynamic import it
  could not fetch.
- Bun: if the descendant snapshot taken before a cell failed, an interrupt no
  longer sends `SIGINT` to any descendant (BUNK-037).
- Bun: Deno compatibility mode runs existing `deno jupyter` notebooks that use supported features
  without edits. `kernel --runtime bun --deno-compat` turns it on;
  `install --runtime bun --as-deno [--force]` installs it as the `deno`
  kernelspec (the replaced one is saved, and `uninstall --as-deno` restores
  it). It adds import maps and scopes from `deno.json`, `https:` and `jsr:`
  imports with a disk cache and lockfile integrity checks, `npm:` at the
  lockfile's versions, JSON imports, and a `Deno` namespace (unimplemented
  members throw an error naming them). It refuses to start on an untested Bun
  unless `--allow-untested-bun` is given. See
  [Deno compatibility mode](https://cdp-kernel.org/docs/integration-bun#deno-compatibility-mode).
- New make targets check a collection of Jupyter notebooks without running it:
  `deno-corpus-scan`, `deno-corpus-check`, `deno-prefetch`, `deno-diff`
  (against Deno 2.1.10), `e2e-deno` and the opt-in `deno-online-dax`.
  `make verify` now includes `e2e-deno`.
- Bun: an interrupt no longer sends `SIGINT` to processes an earlier cell
  started (a port-forward, say), only to those the interrupted cell started
  (BUNK-037).
- Bun: the kernel keeps checkpoints of your top-level bindings before and
  after each cell, in the kernel host's memory only. After a failed cell,
  `await jupyter.rollback({ to?, keep? })` puts the bindings back as they
  were before it (the report lists `restored`, `removed`, `referenceOnly`,
  `kept`, `cleared`, `blocked` and `lost`), and `await jupyter.checkpoints()`
  lists what is kept. `--no-checkpoints` installs a separate kernelspec
  without them. See [Checkpoints and rollback](https://cdp-kernel.org/docs/integration-bun#checkpoints-and-rollback).
- Bun: when Bun exits, crashes or is stopped to interrupt a busy cell, the
  next Bun starts with the plain-data bindings restored, and a stderr notice
  (metadata `cdp_kernel: { state_reset, reason, runtime, restored, lost }`)
  names what was restored and what was lost. The cell's reply is
  `RuntimeExited`, naming the exit code or signal, and its exit note carries
  `runtime_exited` instead of `state_reset`.
- Bun: an interrupt sends `SIGINT` to the processes Bun started and aborts
  `jupyter.signal`; an awaiting cell ends as `Interrupted`, and a cell still
  busy after 500 ms gets Bun's process group killed and restored.
- Bun: output no longer gets lost or reordered. Everything written before a
  cell ends, or before Bun dies, is published before the reply, in the order
  written; output written after a cell ends is published under that cell and
  replayed at the start of the next one (up to 1 MiB). Large outputs and
  look-alike marker text no longer stall the kernel.
- Bun: a cell that throws any value, an uncaught exception or unhandled
  rejection, an unformattable result, or a declaration that shadows a runtime
  global (`Buffer`, `process`, `JSON`, ...) no longer leaves the kernel
  without a reply; an object-literal cell that fails runs once, not twice;
  `stop_on_error` aborts queued cells.
- Bun is started with `--no-install`: a bare import of a package that isn't
  installed fails instead of being fetched from a registry. `npm:` imports
  still install.

## 0.16.0 (2026-11-26)

- In the browser kernel, `jupyter.sql` no longer hangs when DuckDB's
  worker fails to load (for example offline, with its files neither
  served by the page nor cached): the query fails with the load error,
  and the next call in the same kernel tries again
  ([#539](https://github.com/tlockney/cdp-kernel/issues/539)).
- When a runtime is stopped and restarts on the next cell, the stderr note
  carries `cdp_kernel` metadata (`state_reset`, `reason` of `interrupt` or
  `exit`, and `runtime`), so a frontend can tell without matching text. See
  [Interrupts](https://cdp-kernel.org/docs/integrations#telling-a-frontend-the-state-is-gone)
  ([#538](https://github.com/tlockney/cdp-kernel/issues/538)).
- Two installs using different installers (npm and Bun) no longer drop each
  other's entries from `cdp-kernel.lock.json`: recording a version takes a
  lock beside the lockfile and re-reads it first
  ([#537](https://github.com/tlockney/cdp-kernel/issues/537)).

## 0.15.0 (2026-11-21)

- `jupyter.version` is the cdp-kernel version running the cell, and
  `jupyter.runtime` a frozen `{ name, version }` naming the target (`node`,
  `deno`, `bun`, `workerd`, `celld` or `browser`) and the runtime's version
  where it can tell (Node, Deno and Bun; `""` elsewhere), on every target.
  See [The `jupyter` namespace](https://cdp-kernel.org/docs/jupyter-api#version-and-runtime)
  ([#531](https://github.com/tlockney/cdp-kernel/issues/531)).

## 0.14.0 (2026-11-19)

- The browser kernel can have TypeScript's language service: the
  `typescript` option to `startBrowserKernel` takes URLs for TypeScript,
  its lib files and a Web Worker (`@tlockney/cdp-kernel/browser/language-worker`),
  and typed completion, tooltips, type errors (`cdp-kernel.diagnostics.v1`)
  and signature help, definition and rename (`cdp-kernel.language.v1`)
  then work in a page as on the Node targets. Without the option nothing
  changes. Types for imported packages aren't fetched yet, so they are
  `any`. See [The browser](https://cdp-kernel.org/docs/integration-browser#typescript-language-service)
  ([#524](https://github.com/tlockney/cdp-kernel/issues/524)).
- Signature help, jump to definition and rename across cells, for
  frontends that offer them: the kernel answers a `cdp-kernel.language.v1`
  comm, from the cells the frontend shows, and a name declared again in a
  later cell is renamed one declaration at a time. See
  [Signatures, definitions and renames for frontends](https://cdp-kernel.org/docs/notebooks#signatures-definitions-and-renames-for-frontends)
  ([#522](https://github.com/tlockney/cdp-kernel/issues/522)).

## 0.13.0 (2026-11-19)

- `cdp-kernel install` no longer says "fnm has no default alias" for a
  Node under a `node-versions/` directory that isn't fnm's
  ([#510](https://github.com/tlockney/cdp-kernel/issues/510)).
- The package no longer includes TypeScript (24 MB, copied again into each
  installed kernel version). Typed completion and inspection use the
  notebook project's TypeScript 6 if it has one, otherwise TypeScript 6
  installed once into the shared npm cache on first use; completion shows
  runtime values meanwhile, and stays untyped offline. See
  [TypeScript for typed completion](https://cdp-kernel.org/docs/install#typescript-for-typed-completion)
  ([#513](https://github.com/tlockney/cdp-kernel/issues/513)).
- The docs site no longer serves the widget screenshots `progress.png`,
  `temperature.png` and `dice.png`. Typings from 0.9.0 through 0.12.1
  linked to them, so editor hovers on those versions lose the images;
  upgrade to get the current typings
  ([#503](https://github.com/tlockney/cdp-kernel/issues/503)).
- Type errors as you type, for frontends that show them: the kernel
  answers a `cdp-kernel.diagnostics.v1` comm with the errors TypeScript
  finds in the cell being edited, checked against the cells that ran,
  leaving out those notebook rules make false (a name declared again, an
  import that hasn't run). See
  [Type errors for frontends](https://cdp-kernel.org/docs/notebooks#type-errors-for-frontends)
  ([#514](https://github.com/tlockney/cdp-kernel/issues/514)).

## 0.12.3 (2026-11-17)

- `cdp-kernel install` writes a kernelspec that survives Node upgrades. An
  npm install is copied, with its dependencies, to `cdp-kernel/<version>/`
  in Jupyter's data directory (as hard links where it can, so it takes no
  extra space while the npm install exists), and the kernelspec runs `node` or `deno`
  through the version manager's shim or link (mise, asdf, volta, Homebrew,
  fnm's default alias), not through the versioned paths that broke when
  that Node was removed. nvm and n have no stable path, so their binary is
  kept and `install` says so. `install --pin` keeps the exact binary, and `uninstall`
  removes package copies no kernelspec runs. Kernelspecs
  written by earlier releases keep their old paths: reinstall cdp-kernel and
  re-run `cdp-kernel install`
  ([#508](https://github.com/tlockney/cdp-kernel/issues/508)).

## 0.12.2 (2026-11-14)

- The docs show the real output of more examples: the tables, SQL
  results and charts in the `jupyter` namespace guide, and every example
  in the `jupyter` reference that runs on its own, including a counter
  widget that runs on the page. Docs notebooks now run with nbclient,
  which saves widget state
  ([#499](https://github.com/tlockney/cdp-kernel/issues/499)).
- The widgets guide and reference show live widgets instead of
  screenshots. The docs build runs each example, sends the clicks and
  slider moves the screenshots showed as the view would, and saves the
  kernel's replies, so each widget runs on the page as the kernel left it.
  `npm run docs:widgets` is gone, and so are the screenshots, except the
  three that 0.12.1's typings link to (#503)
  ([#501](https://github.com/tlockney/cdp-kernel/issues/501)).

## 0.12.1 (2026-11-14)

- `SQL_MODULES` names what `jupyter.sql` loads in the browser target:
  DuckDB's module and its wasm and worker files. A page that maps them
  in `modules` runs SQL offline; a variant left unmapped still loads
  from jsDelivr
  ([#495](https://github.com/tlockney/cdp-kernel/issues/495)).

## 0.12.0 (2026-11-14)

- The browser kernel's `modules` option maps import specifiers to URLs
  the page serves, ahead of the CDN, and `CHART_MODULES` names the
  packages `jupyter.chart` loads, so a page can ship them and draw
  charts offline
  ([#491](https://github.com/tlockney/cdp-kernel/issues/491)).
- A table bigger than its output pages through the kernel: the output
  names it as `ganymede.page`, and a frontend asks for more rows, sorted
  by a column if it likes, over the `ganymede.table.v1` comm. The kernel
  keeps the last 16 such tables
  ([#489](https://github.com/tlockney/cdp-kernel/issues/489)).
- The `jupyter` namespace guide and the `jupyter` reference group their
  members by topic: showing output, data, asking and interrupting, and
  notebooks as programs. Mentions of anywidget link to the widget model
  ([#486](https://github.com/tlockney/cdp-kernel/issues/486)).
- The widgets and comms reference opens with an overview of when to use
  a widget and when a comm, groups the widget model's members (state,
  events, custom messages, closing) and puts `jupyter.comm` and the
  `Comm` object under one Comms section. Mentions of anywidget there and
  in the widgets guide link to [anywidget](https://anywidget.dev).
  Existing links keep working
  ([#485](https://github.com/tlockney/cdp-kernel/issues/485)).

## 0.11.0 (2026-11-13)

- `jupyter.table(value, options?)` shows rows as a table: an array of
  row objects or arrays, an Arrow table, a Polars DataFrame or a
  `@duckdb/node-api` result. The output is
  `application/vnd.dataresource+json` with up to 1,000 rows (`limit`, at
  most 10,000 and 1 MB) and the total row count, a plain HTML table of
  the first and last rows, and a text summary of each column's type and
  range for agents. Arrow tables and DuckDB results now show this way
  as a cell's value, and Polars DataFrames show the new output instead of
  50 rows and a 10-row HTML table
  ([#475](https://github.com/tlockney/cdp-kernel/issues/475)).
- `` jupyter.sql`...` `` runs SQL on an in-memory DuckDB database, with
  each `${value}` as a bound parameter, and resolves to a result that
  shows as a table and has `columns` and `rows`. `jupyter.sql.load`
  makes a table from a CSV, Parquet or JSON file, rows, an Arrow table or
  a DataFrame; `query`, `raw`, `close` and `connection` cover the rest.
  DuckDB loads on the first query: `@duckdb/node-api` on Node, Deno and
  Bun, duckdb-wasm from a CDN on the browser target. Not on workerd or
  celld ([#477](https://github.com/tlockney/cdp-kernel/issues/477)).
- `jupyter.chart(spec)` and `jupyter.chart(Plot, options)` draw a
  Vega-Lite or Vega spec, or an Observable Plot chart, in the kernel as
  one SVG with its title and legend inside, plus a text summary. Text
  and axes are drawn in `currentColor`. vega, vega-lite and linkedom
  load on first use. Not on workerd or celld
  ([#479](https://github.com/tlockney/cdp-kernel/issues/479)).
- An example notebook, [Tables, SQL and charts](https://cdp-kernel.org/docs/example-data-output),
  shows `jupyter.table`, `jupyter.sql` and `jupyter.chart` together
  ([#481](https://github.com/tlockney/cdp-kernel/issues/481)).
- The site's landing page puts Node and Deno first and lists Bun, workerd
  and celld under "Also runs on"
  ([#468](https://github.com/tlockney/cdp-kernel/issues/468)).
- The `jupyter.host()` docs and editor types no longer say
  `notebooks.results`, `notebooks.run` and `self.*` are missing from the
  server: Ganymede 0.8.0 answers them
  ([#468](https://github.com/tlockney/cdp-kernel/issues/468)).

## 0.10.0 (2026-11-11)

- esbuild, which bundles npm imports for workerd and celld cells, is now
  0.28 (was 0.25), on npm and JSR. It needs macOS 12 or later
  ([#457](https://github.com/tlockney/cdp-kernel/issues/457)).
- Parameters and named results, so a notebook can run as a program:
  `jupyter.params` holds the run's parameters, a JSON object passed in the
  kernel's `GANYMEDE_PARAMS` environment variable (or the browser
  target's `params` option), and `jupyter.result(name, value)` publishes a
  value under a name as an `application/vnd.ganymede.result+json` output
  that a caller such as `ganymede execute --results` reads by name
  ([#456](https://github.com/tlockney/cdp-kernel/issues/456)).
- `jupyter.host()`: under a Ganymede server, read and search other
  notebooks from a cell through the server's host API, with no token in
  the kernel. Resolves to `null` elsewhere. Calls take `{ signal }`
  (default `jupyter.signal`) and reject with a `HostError` and a `code`
  ([#461](https://github.com/tlockney/cdp-kernel/issues/461)).
- When the runtime exits (`process.exit()` in a cell, or a crash), the
  kernel closes the comms that died with it, so frontends don't keep
  widgets or comms no runtime answers
  ([#461](https://github.com/tlockney/cdp-kernel/issues/461)).

## 0.9.0 (2026-11-09)

- A cell can redeclare a name an earlier cell declared another way:
  `import { x }` after `const x`, or `let df` after `const df`. Before,
  it failed with "Identifier has already been declared" until a restart,
  since the inspector's REPL mode only allows the same kind of
  declaration again. Top-level `const` and import bindings now run as
  `let` on the CDP targets, so reassigning a top-level `const` from a
  later cell no longer throws. One case goes the other way: a name an
  earlier cell declared with `var` or `function` can't be imported by a
  later cell any more (restart the kernel, or rename)
  ([#444](https://github.com/tlockney/cdp-kernel/issues/444)).
- Reference pages for [`jupyter`](https://cdp-kernel.org/docs/jupyter-reference)
  and [widgets and comms](https://cdp-kernel.org/docs/widgets-reference):
  each member's arguments, return value, errors and an example. They are
  generated from the doc comments on the globals' types, so editors that
  load `@tlockney/cdp-kernel/globals` show the same text on hover
  ([#440](https://github.com/tlockney/cdp-kernel/issues/440)).
- The kernel answers on shell and control only once all five ports in
  the connection file are bound. Before, a client could get
  `kernel_info_reply` while the heartbeat port was still unbound
  ([#438](https://github.com/tlockney/cdp-kernel/issues/438)).
- The [support policy](https://cdp-kernel.org/docs/support) now tests
  every supported Node line on Linux and the newest one on macOS; Node 22
  and 24 are no longer run on macOS for each pull request
  ([#434](https://github.com/tlockney/cdp-kernel/issues/434)).
- The browser target is covered by the [support policy](https://cdp-kernel.org/docs/support):
  CI tests it in Chromium, WebKit and Firefox, and it is no longer
  labelled experimental. Nothing in it changed
  ([#429](https://github.com/tlockney/cdp-kernel/issues/429)).

## 0.8.0 (2026-11-06)

- Cell code can see an interrupt: `jupyter.signal` is an `AbortSignal`
  that an interrupt aborts. A cell awaiting a comm reply, or other work
  only it can end, can pass it on and stop on interrupt, on every
  runtime. Each cell gets its own signal, as does a comm handler that
  starts while no cell runs, so an interrupt stops only the running work
  ([#418](https://github.com/tlockney/cdp-kernel/issues/418),
  [#421](https://github.com/tlockney/cdp-kernel/issues/421)).
- Opt-in crash reports: with `CDP_KERNEL_CRASH_REPORTS=1` in its
  environment, the kernel sends faults in its own code (not errors in
  cells) to Sentry, scrubbed of paths and content. Off by default; no new
  dependency ([#422](https://github.com/tlockney/cdp-kernel/issues/422)).
- The kernel supports kernel subshells (JEP 91): `kernel_info_reply`
  lists `kernel subshells`, the control channel answers
  `create_subshell_request`, `delete_subshell_request` and
  `list_subshell_request`, and shell messages with a `subshell_id` run
  on their subshell's queue. JupyterLab sends comm messages on a
  subshell, so a comm handler runs while a cell awaits its message, and
  a cell can wait for a frontend's reply over a comm. Cells sent on a
  subshell still run in turn on the main shell. The protocol version is
  5.5 ([#417](https://github.com/tlockney/cdp-kernel/issues/417)).
- The kernel answers `usage_request` on the control channel with
  ipykernel's `usage_reply` fields. On Node, Deno, Bun and workerd,
  `kernel_memory` and `kernel_cpu` include the target process, where
  cells run; celld and the browser target leave those two out
  ([#409](https://github.com/tlockney/cdp-kernel/issues/409),
  [#410](https://github.com/tlockney/cdp-kernel/issues/410)).
- `kernel_info_reply`'s `language_info.mimetype` is
  `application/typescript` instead of `text/x.typescript`, so
  jupyterlab-lsp attaches TypeScript language servers to cdp-kernel
  notebooks. JupyterLab picks the server by a language it derives from
  the MIME type, and `text/x.typescript` gave `x.typescript`, which no
  server lists ([#400](https://github.com/tlockney/cdp-kernel/issues/400)).

- `cdp-kernel --help` (or `-h`, `help`) prints the usage, and an
  unknown option or a missing value says which instead of printing a
  Node stack trace ([#414](https://github.com/tlockney/cdp-kernel/issues/414)).

## 0.7.2 (2026-11-02)

- The workerd target runs workerd's own binary when it finds the npm
  package's `bin/workerd` script, which is what a project gets when npm
  skips the package's install script (as the npm that comes with Node 27
  does unless allowed). Stopping that script left workerd running, so a
  restarted or shut-down kernel kept it and the tests hung on Node 27
  ([#397](https://github.com/tlockney/cdp-kernel/issues/397)).
- The Deno debugger test for exceptions in the runtime's own code sets
  up its helpers the way a cell runs, so a garbage collection can no
  longer fail it with "Promise was collected"
  ([#394](https://github.com/tlockney/cdp-kernel/issues/394)).
- The workerd and celld end-to-end fetch test accepts any HTTP status
  from example.com, which answers 503 to macOS runners for minutes at a
  time and failed two nightly runs
  ([#390](https://github.com/tlockney/cdp-kernel/issues/390),
  [#392](https://github.com/tlockney/cdp-kernel/issues/392)).
- An interrupt on the browser target cancels the host requests in
  flight: the page's handler sees its `AbortSignal` abort, and the
  Worker's `host.request` rejects with an `AbortError`. Before, a cell
  waiting on a request ended, but the page never learned the call was
  dead, so a native dialog it opened stayed up
  ([#388](https://github.com/tlockney/cdp-kernel/issues/388)).

## 0.7.1 (2026-10-19)

- The browser target can offer cells a page's own features: `preload`
  modules run in the Worker before the first cell and after each restart,
  and get a `host` whose requests the page answers with its `host`
  handler, with cancellation through an `AbortSignal`. A `capabilities`
  option is returned in `kernel_info_reply`, and `notifyHost` sends the
  Worker events
  ([#384](https://github.com/tlockney/cdp-kernel/issues/384)).
- The debugger no longer stops on an exception thrown in Deno's or
  Node's own built-in code (`ext:` and `node:` scripts), as Chrome's
  ignore list does. With "Caught Exceptions" on, Deno's lazy setup of
  `node:process` threw and caught one before the cell's own exception and
  could leave the cell waiting. Stepping also skips over that code
  ([#380](https://github.com/tlockney/cdp-kernel/issues/380)).
- Bun, workerd and celld targets that never become ready are stopped after
  60 s, as Node and Deno targets already were, and the first cell reports
  the failure instead of waiting forever. An interrupt while a target is
  starting now ends the cell waiting for it
  ([#336](https://github.com/tlockney/cdp-kernel/issues/336)).
- `execute_request`'s `user_expressions` are evaluated after a cell that
  succeeds, and `execute_reply` returns each one's MIME bundle, or the
  error it threw, as ipykernel does. They were ignored before.
- `kernel_info_reply`'s `language_info.version` is the installed
  TypeScript's version instead of `"5"`
  ([#340](https://github.com/tlockney/cdp-kernel/issues/340)).
- Starting a workerd kernel no longer trusts other users' entries in the
  temp directory when it cleans up after dead kernels: it skips any
  `cdpk-workerd-*` directory that isn't a private one of this user's, so
  a planted `owner.json` can't make it kill another process (on macOS) or
  stop the kernel starting. A cleanup that fails is ignored
  ([#335](https://github.com/tlockney/cdp-kernel/issues/335)).
- `cdp-kernel install --name` accepts only the names `uninstall` does
  (letters, digits, `.`, `_` and `-`, not `.` or `..`), so a name with a
  path separator can't write `kernel.json` outside the kernels directory
  ([#338](https://github.com/tlockney/cdp-kernel/issues/338)).
- A message from a Node or Deno inspector, or from the workerd or celld
  driver, that isn't JSON no longer crashes the kernel: the target's
  pending calls fail and it restarts on the next cell
  ([#337](https://github.com/tlockney/cdp-kernel/issues/337)).
- The JupyterLab debugger writes its cell files only into a temp
  directory that is the kernel user's own and closed to others. If
  another user made `cdp-kernel_<pid>` first, the kernel skips the files
  (the frontend has the cells anyway) instead of following symlinks
  planted there, and leaves that directory alone at exit
  ([#339](https://github.com/tlockney/cdp-kernel/issues/339)).

## 0.7.0 (2026-10-19)

- Experimental: the kernel runs in a web page, with cells in a Web Worker
  and `npm:` imports from esm.sh. `scripts/build-browser.mjs` bundles it;
  [The browser](https://cdp-kernel.org/docs/integration-browser) says what
  works. The kernel's message handling moved to `src/kernel-core.ts`,
  which has no Node imports; the kernel process is unchanged.
- The npm package exports the browser kernel: `@tlockney/cdp-kernel/browser`
  (`startBrowserKernel`, typed) and `@tlockney/cdp-kernel/browser/worker`
  (the cells' Worker script), built by `scripts/build-browser.mjs` during
  `npm run build`. Not on JSR yet
  ([#333](https://github.com/tlockney/cdp-kernel/issues/333)).
- A cell's error traceback points at cells as `In[n]` and at the line
  you wrote, TypeScript types included, instead of `<anonymous>` and the
  line of the stripped JavaScript; that holds for a function an earlier
  cell defined. The error message's metadata also carries the traceback
  as structured frames (file, line, function, source lines around the
  failing one, the cell's execution count and `cellId`, and a `library`
  flag), under nteract's `application/vnd.nteract.traceback+json`.
  Cells now run under a `//# sourceURL` of `$cdpk$cell-<hash>.ts`, which
  is what a stack read in code shows
  ([#322](https://github.com/tlockney/cdp-kernel/issues/322)).
- A debug console expression that throws before its first `await` (a typo
  is enough) no longer occasionally fails with "Promise was collected" on
  Deno. The expression now yields one task before running, as cells do
  ([#329](https://github.com/tlockney/cdp-kernel/issues/329)).
- Vega and Vega-Lite charts come with a `text/plain` summary: the mark,
  each encoded field with its type and value range, the title and the row
  count, with a line per layer, view or facet panel. Frontends that can't
  draw the chart (`jupyter console`, nbconvert to text, agents reading the
  notebook) now show something useful. DataFrames get the same: row and
  column counts and each column's type
  ([#321](https://github.com/tlockney/cdp-kernel/issues/321)).
- The acquisition scrubber in the MoMA example notebooks renders in
  JupyterLab. Its widget module exported a function taking `{ model, el }`,
  which anywidget calls as a factory with no arguments, so it failed with
  "Cannot destructure property 'model' of 'undefined'". The docs site's
  widget replay now treats a default-exported function the same way
  ([#327](https://github.com/tlockney/cdp-kernel/issues/327)).
- The landing page has a "Notebooks without Python" section linking to
  [Ganymede](https://ganymede-server.com), a Rust Jupyter server that
  serves JupyterLab with no Python installed
  ([#325](https://github.com/tlockney/cdp-kernel/issues/325)).
- CI runs the browser target's test (`test/browser.test.ts`) in
  Playwright's Chromium, WebKit and Firefox; until now it was skipped
  everywhere. `CDPK_BROWSER` picks the engine when running it locally
  ([#319](https://github.com/tlockney/cdp-kernel/issues/319)).
- With the debugger's "caught exceptions" filter on, a debug console
  expression that throws (a typo is enough) no longer pauses the target in
  the kernel's own call. On Node the request hung until Continue; on Deno
  the pause ended by itself and the runtime then ran no timers or
  immediates, so every later cell hung. The kernel's own inspector calls
  (debug console, rich variable view, Shift-Tab, error descriptions) now
  run with exception pauses held off
  ([#307](https://github.com/tlockney/cdp-kernel/issues/307)).
- Releases are cut by starting the `publish` workflow on `main` with a
  version; it tags the commit once CI passes, then publishes. The
  `release` workflow is gone: the publish run it started had
  `github-actions[bot]` as its actor, which JSR refused (#315).
- Notebook output on the docs site reads in dark mode: the MoMA example's
  wall labels set their own text color, SVG charts sit on a light panel,
  and the scrubber widget's year labels follow the page's text color
  ([#312](https://github.com/tlockney/cdp-kernel/issues/312)).

## 0.6.0 (2026-10-18)

- Node and Deno targets no longer keep the data of every comm message from
  the frontend, so dragging a widget's slider for a while doesn't grow the
  runtime. V8 kept each message as compiled source; messages now reach the
  target over its stdin
  ([#287](https://github.com/tlockney/cdp-kernel/issues/287)).
- Node and Deno targets no longer keep every cell's result and thrown
  error in memory. The inspector held each one it returned until released,
  so a session that showed large values (arrays, images) grew without
  bound; the kernel now releases them once the cell's output is shown
  ([#286](https://github.com/tlockney/cdp-kernel/issues/286)).
- The kernel starts its runtime only after it has bound all five ports
  from the connection file. A Deno runtime binds its inspector to a random
  port within milliseconds of starting and could take one of them, so the
  kernel died at startup with `EADDRINUSE`
  ([#257](https://github.com/tlockney/cdp-kernel/issues/257)).
- Deno's "Debugger session started." notice no longer shows up in the
  first cell's output when it arrives late
  ([#281](https://github.com/tlockney/cdp-kernel/issues/281)).
- Cells on Node and Deno that show output (a result, `display()`,
  `console.log`) no longer wait ~40 ms for the inspector socket: a trivial
  cell takes 7 ms instead of 48 ms on Node. Messages from the target now
  travel on its stdout, and the session that runs cells receives no
  inspector events
  ([#271](https://github.com/tlockney/cdp-kernel/issues/271)).
- A Node or Deno runtime could stop running `setTimeout` callbacks for
  good, leaving the kernel waiting on a cell or comm message forever. A
  kernel request that arrived while the runtime's own timer code ran
  could make the runtime lose its 1 ms timer list. Cells and comm
  handlers now yield with `setImmediate` instead
  ([#237](https://github.com/tlockney/cdp-kernel/issues/237)).
- Completion knows declared types: TypeScript's language service runs over
  the executed cells plus the one being edited, so `x.` lists a typed
  value's members even before it has a value, completion works inside
  expressions (`[1, 2].map((n) => n.toF`), and `npm:`/`jsr:` imports
  complete from their declarations. Runtime-only names are still listed
  after the typed ones, and JupyterLab shows each match's kind. The service
  runs in a worker thread started on the first completion (that first
  request is answered from the runtime alone) and ended after 10 minutes
  without one; it takes about 150 MB while running. Node targets get
  `@types/node` from the notebook's project, or installed once into the
  per-user npm cache. `--no-language-service` turns it off. `typescript` is
  now a dependency
  ([#273](https://github.com/tlockney/cdp-kernel/issues/273)).
- Shift-Tab inspection shows the declared type, signature and JSDoc from
  the same language service, then the runtime's value preview and
  properties. It also works on names that have no value yet and on members
  of expressions the runtime can't evaluate
  ([#274](https://github.com/tlockney/cdp-kernel/issues/274)).
- Typed completion and inspection know each target's globals: `deno types`
  on Deno, `@types/bun` on Bun, and on workerd and celld a Workers
  project's `worker-configuration.d.ts` (from `wrangler types`), else
  `@cloudflare/workers-types`. On Deno, imports an executed cell made
  (`npm:`, `jsr:`, URLs, the project's import map) are typed from Deno's
  own cache, found with `deno info`; nothing new is fetched for completion.
  On Bun, `npm:`/`jsr:` types come from Bun's install cache
  ([#275](https://github.com/tlockney/cdp-kernel/issues/275)).
- The docs describe typed completion and inspection, where types come
  from, their cost and limits, and `--no-language-service`
  ([#276](https://github.com/tlockney/cdp-kernel/issues/276)).
- Node 22.18+ is supported as the host and as a target; `engines` was
  `>=24`. 22.18 is the first Node 22 that strips TypeScript types without
  a flag, which imported `.ts` files rely on. CI adds Node 22 on Linux and
  macOS. The one difference found: Node 22 formats symbol keys as
  `{ [Symbol(k)]: 1 }`
  ([#264](https://github.com/tlockney/cdp-kernel/issues/264)).
- `kernel_info_request` on shell is answered without waiting for the
  runtime to start, so clients probing during a slow start get one reply
  instead of queuing more. Until the runtime is up, the banner leaves out
  its versions. `interrupt_reply` now waits at most 1 s for the runtime,
  under the 5 s clients allow control requests
  ([#253](https://github.com/tlockney/cdp-kernel/issues/253)).
- The kernel exits, stopping its runtime, when the server named by
  `JPY_PARENT_PID` exits, as ipykernel does, so a server that is killed or
  crashes no longer leaves kernels running. Without the variable (a kernel
  started by hand) nothing changes; on Windows it is ignored
  ([#254](https://github.com/tlockney/cdp-kernel/issues/254)).
- `cdp-kernel list` and `cdp-kernel uninstall [NAME...] [--all]` list and
  remove the kernelspecs cdp-kernel installed, without Jupyter. They use
  the same kernels directory as `install` and leave other kernels'
  kernelspecs alone
  ([#249](https://github.com/tlockney/cdp-kernel/issues/249)).
- `--type-strip sucrase` strips cells' types with sucrase, plain JavaScript,
  instead of esbuild's native binary, and an embedder can pass its own type
  stripper. sucrase is an optional dependency, loaded only when picked; it
  rejects decorators, `accessor` fields and namespaces
  ([#234](https://github.com/tlockney/cdp-kernel/issues/234),
  [#238](https://github.com/tlockney/cdp-kernel/issues/238)).
- A kernel that is SIGKILLed no longer leaves runtimes behind: a helper
  process started with the kernel kills the runtimes it registered, and
  removes their temp directories, when the kernel dies. This covers celld
  and a Node or Deno runtime busy in a cell ([#240](https://github.com/tlockney/cdp-kernel/issues/240)), and Miniflare's
  workerd ([#241](https://github.com/tlockney/cdp-kernel/issues/241)).
- When the kernel can't bind a connection-file port, it writes what holds
  the port (sockets and their processes, from `/proc` on Linux) to stderr
  ([#257](https://github.com/tlockney/cdp-kernel/issues/257)).
- The debugger moves a breakpoint off a line the type stripper blanked to
  the next line that runs ([#239](https://github.com/tlockney/cdp-kernel/issues/239)), and esbuild is loaded only when a
  cell needs it ([#238](https://github.com/tlockney/cdp-kernel/issues/238)).
- A container image with JupyterLab and every runtime
  ([#267](https://github.com/tlockney/cdp-kernel/issues/267)), published to `ghcr.io/tlockney/cdp-kernel` with each release
  ([#269](https://github.com/tlockney/cdp-kernel/issues/269)), a devcontainer built from it ([#268](https://github.com/tlockney/cdp-kernel/issues/268)), and Binder and
  Codespaces links ([#270](https://github.com/tlockney/cdp-kernel/issues/270)).
- Docs: Ganymede as a way to run notebooks without Python ([#250](https://github.com/tlockney/cdp-kernel/issues/250)), what
  VS Code needs to draw widgets ([#228](https://github.com/tlockney/cdp-kernel/issues/228)), the support policy and 1.0
  checklist ([#261](https://github.com/tlockney/cdp-kernel/issues/261)), and `CONTRIBUTING.md`, `SECURITY.md` and issue
  templates ([#262](https://github.com/tlockney/cdp-kernel/issues/262)).
- CI runs the tests nightly against the latest runtime releases
  ([#259](https://github.com/tlockney/cdp-kernel/issues/259)), adds a soak test of one long session per runtime ([#260](https://github.com/tlockney/cdp-kernel/issues/260)),
  and benchmarks startup and per-cell latency ([#265](https://github.com/tlockney/cdp-kernel/issues/265)). Releases can be
  cut from the Actions tab with the `release` workflow ([#235](https://github.com/tlockney/cdp-kernel/issues/235)).

## 0.5.0 (2026-10-16)

Changes in behavior:

- The npm and Bun package caches follow `XDG_CACHE_HOME`, as the runtime
  cache already did. With it set, packages are downloaded again into the
  new location, and `~/.cache/cdp-kernel/{npm,bun}` can be deleted
  ([#163](https://github.com/tlockney/cdp-kernel/issues/163)).
- On Bun, `console` output is formatted as on Node, and stdout and stderr
  writes are synchronous, so a large write before `prompt()` no longer
  deadlocks ([#180](https://github.com/tlockney/cdp-kernel/issues/180)).
- `stop_on_error` is honoured: execute requests queued behind a failed cell
  are aborted instead of run
  ([#123](https://github.com/tlockney/cdp-kernel/issues/123)).
- `process.exit()` or `Deno.exit()` in a cell ends the runtime, and the
  next cell starts a fresh one
  ([#130](https://github.com/tlockney/cdp-kernel/issues/130)).

New:

- On Node, `.ts`, `.tsx` and `.jsx` files imported by a cell are compiled
  with esbuild when Node's type stripping can't handle them (enums,
  namespaces, parameter properties, JSX)
  ([#73](https://github.com/tlockney/cdp-kernel/issues/73),
  [#91](https://github.com/tlockney/cdp-kernel/issues/91)).
- Cells can use standard decorators and `accessor` fields
  ([#142](https://github.com/tlockney/cdp-kernel/issues/142)), anonymous
  `export default class/function` and `import x = require()`
  ([#143](https://github.com/tlockney/cdp-kernel/issues/143)).
- `--deno-compat` throws a clear error for a `Deno` member it doesn't
  implement ([#172](https://github.com/tlockney/cdp-kernel/issues/172)).
- Documentation site at [cdp-kernel.org/docs](https://cdp-kernel.org/docs/),
  with getting started, runtime, troubleshooting, security, VS Code and
  CLI reference pages, and this changelog.

Jupyter protocol:

- Interrupting a cell blocked in `prompt()` makes `prompt()` throw instead
  of wedging the kernel, and a stale `input_reply` no longer answers the
  next prompt ([#121](https://github.com/tlockney/cdp-kernel/issues/121)).
- Malformed JSON from a cell or the stdin port no longer crashes the
  kernel ([#122](https://github.com/tlockney/cdp-kernel/issues/122)); a
  shell handler that throws replies with an error
  ([#125](https://github.com/tlockney/cdp-kernel/issues/125)).
- A silent request publishes no `execute_input`, a shell
  `shutdown_request` is handled, and control requests publish busy/idle
  ([#124](https://github.com/tlockney/cdp-kernel/issues/124)).
- A frontend-opened comm whose `comm_open` handler throws is dropped
  ([#137](https://github.com/tlockney/cdp-kernel/issues/137)).

Fixes:

- Runtimes no longer outlive the kernel: they are killed when it exits by
  SIGTERM, SIGHUP, an uncaught error or shutdown during startup
  ([#127](https://github.com/tlockney/cdp-kernel/issues/127),
  [#218](https://github.com/tlockney/cdp-kernel/issues/218)); Node and Deno
  targets exit when their kernel is SIGKILLed
  ([#219](https://github.com/tlockney/cdp-kernel/issues/219)); workerd
  processes and directories left by a dead kernel are cleaned up
  ([#220](https://github.com/tlockney/cdp-kernel/issues/220)); workerd is
  SIGKILLed when SIGTERM doesn't stop it
  ([#128](https://github.com/tlockney/cdp-kernel/issues/128)).
- Deadlocks: `prompt()` after a large write on Node
  ([#131](https://github.com/tlockney/cdp-kernel/issues/131)), a display
  payload `JSON.stringify` rejects
  ([#129](https://github.com/tlockney/cdp-kernel/issues/129)), and requests
  on a closed session ([#133](https://github.com/tlockney/cdp-kernel/issues/133)).
  An interrupt during result formatting reports `Interrupted`
  ([#135](https://github.com/tlockney/cdp-kernel/issues/135)).
- Fewer startup failures: a runtime whose start fails or stalls is stopped
  ([#52](https://github.com/tlockney/cdp-kernel/issues/52)); intermittent
  "Promise was collected" errors are fixed
  ([#50](https://github.com/tlockney/cdp-kernel/issues/50),
  [#55](https://github.com/tlockney/cdp-kernel/issues/55)); celld retries a
  start that loses a port race; a kernel port briefly in use at startup is
  retried ([#160](https://github.com/tlockney/cdp-kernel/issues/160)); a
  start whose bootstrap never installs fails with an error
  ([#134](https://github.com/tlockney/cdp-kernel/issues/134)).
- Cell results: a trailing sequence expression returns its last value on
  Bun, workerd and celld
  ([#140](https://github.com/tlockney/cdp-kernel/issues/140)); a trailing
  side-effect or type-only import is not the result
  ([#139](https://github.com/tlockney/cdp-kernel/issues/139)); stack-trace
  line numbers no longer shift
  ([#150](https://github.com/tlockney/cdp-kernel/issues/150)); the
  completeness check handles escaped backticks and regex literals
  ([#126](https://github.com/tlockney/cdp-kernel/issues/126)); `.ts`/`.tsx`
  imports with a query or fragment are compiled
  ([#145](https://github.com/tlockney/cdp-kernel/issues/145)).
- workerd and celld: a module that threw while loading is re-sent
  ([#147](https://github.com/tlockney/cdp-kernel/issues/147)); errors from
  timers and rejections after a cell are reported
  ([#148](https://github.com/tlockney/cdp-kernel/issues/148)); `npm:`/`jsr:`
  installs no longer block heartbeat and interrupt
  ([#149](https://github.com/tlockney/cdp-kernel/issues/149)).
- Deno target: `Deno.` completes and Shift+Tab inspects `Deno.*` again
  ([#132](https://github.com/tlockney/cdp-kernel/issues/132)).
- `cdp-kernel.lock.json` is written atomically, a live install lock is no
  longer stolen, and a corrupt lockfile names its path
  ([#144](https://github.com/tlockney/cdp-kernel/issues/144)).
- Runtime stderr notices are filtered per line, so user lines starting
  with "Download" are kept
  ([#136](https://github.com/tlockney/cdp-kernel/issues/136)); WebSocket
  fragmented binary messages and Close frames are handled
  ([#138](https://github.com/tlockney/cdp-kernel/issues/138)); cleanup of
  buffers, debugger files, token comparison and image errors
  ([#152](https://github.com/tlockney/cdp-kernel/issues/152)).
- npm installs run through `cmd.exe` on Windows
  ([#51](https://github.com/tlockney/cdp-kernel/issues/51)). Windows is
  still not supported.
- LICENSE credits the MurmurHash2 port's JupyterLab and Gary Court
  licenses ([#154](https://github.com/tlockney/cdp-kernel/issues/154)).
- CI tests Deno 2.x (latest) only, pins Bun 1.4, and smoke-tests the
  published JSR package after each release
  ([#146](https://github.com/tlockney/cdp-kernel/issues/146)).

## 0.4.0 (2026-10-15)

- JupyterLab's visual debugger on Node and Deno: breakpoints, stepping,
  variables and pause on exceptions, over CDP
  ([#18](https://github.com/tlockney/cdp-kernel/issues/18)).
- Inspection tooltips (Shift+Tab) and input history
  ([#10](https://github.com/tlockney/cdp-kernel/issues/10)).
- An opt-in `cdp-kernel.lock.json` pins `npm:`/`jsr:` versions per
  notebook, and installs are serialized
  ([#14](https://github.com/tlockney/cdp-kernel/issues/14)).
- `npm:` installs save exact versions, so a range stays at what it first
  resolved to, and `jsr:` works with npm 12
  ([#39](https://github.com/tlockney/cdp-kernel/issues/39),
  [#40](https://github.com/tlockney/cdp-kernel/issues/40)). Caches written
  by 0.3.0 or earlier can be deleted to start fresh.
- JSR kernelspecs start on release day despite Deno's minimum dependency
  age ([#12](https://github.com/tlockney/cdp-kernel/issues/12)).
- CI covers Node 24 and 26 with Deno 2.9 and the latest 2.x, on Linux and
  macOS ([#15](https://github.com/tlockney/cdp-kernel/issues/15)).
- A MoMA collection example notebook.

## 0.3.0 (2026-10-14)

- New targets: Bun ([#7](https://github.com/tlockney/cdp-kernel/issues/7)),
  workerd ([#8](https://github.com/tlockney/cdp-kernel/issues/8)) and celld
  ([#25](https://github.com/tlockney/cdp-kernel/issues/25)).
- In a Workers project, cells get the project's bindings as `env`
  ([#26](https://github.com/tlockney/cdp-kernel/issues/26)).

## 0.2.0 (2026-10-14)

- Jupyter comms and anywidget-style widgets with `jupyter.widget`
  ([#9](https://github.com/tlockney/cdp-kernel/issues/9)).
- Deno targets honour the notebook's Deno project config
  ([#13](https://github.com/tlockney/cdp-kernel/issues/13)).
- Type declarations for the `jupyter` global
  ([#11](https://github.com/tlockney/cdp-kernel/issues/11)).
- `kernel_info` reports the real version, and the inspector's URL is kept
  private ([#22](https://github.com/tlockney/cdp-kernel/issues/22)).

## 0.1.1 (2026-10-14)

First release on npm and JSR. A Jupyter kernel ported from `deno jupyter`
(v2.9.6) that runs cells on Node or Deno over the Chrome DevTools Protocol:
the `jupyter` display API, TypeScript, `npm:` and `jsr:` imports,
interrupt, `prompt()`/`confirm()`, and an opt-in `Deno` namespace for Node.
