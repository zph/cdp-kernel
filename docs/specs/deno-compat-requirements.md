# Deno Jupyter notebook compatibility on the Bun kernel: requirements

## Overview

The Bun kernel SHALL run Deno Jupyter notebooks that use the features specified below without edits to
the notebooks or to the helper modules they import.

System name: **the kernel** (cdp-kernel with the Bun target). "Project config" means the nearest
`deno.json` or `deno.jsonc` at or above the notebook's working directory; "lockfile" means the `deno.lock`
beside it.

## Import resolution

- DENOC-001: WHERE a project config exists, WHEN a cell or a module loaded on its behalf imports a bare or
  aliased specifier, the kernel SHALL resolve it through the config's `imports` and `scopes` as Deno does,
  before Bun's own resolution.
- DENOC-002: WHEN a module imports an `https:` specifier, the kernel SHALL fetch it, keep it in an on-disk
  cache, and load it as TypeScript or JavaScript by its media type. Specifiers inside it SHALL resolve
  against its URL, including redirects. IF a remote module imports a `file:` URL or a local path, or an
  `https:` module imports an `http:` URL, THEN the kernel SHALL fail the import as Deno does.
- DENOC-003: IF the lockfile records a hash for a remote URL or `jsr:` package, THEN the kernel SHALL load
  only content with that hash, and SHALL fail the import with an error naming the URL otherwise. The kernel
  SHALL honour the lockfile's `redirects`, SHALL NOT write the lockfile, and IF the lockfile cannot be
  parsed, THEN SHALL fail every remote import with an error naming the lockfile.
- DENOC-004: WHEN a module imports a `jsr:` specifier, the kernel SHALL load the version the lockfile pins,
  or else the highest version matching the requested range, and SHALL resolve the package's `exports` as
  Deno does.
- DENOC-005: WHEN a module imports an `npm:` specifier, the kernel SHALL handle it as BUNK-040 does for
  cells (exact-version install, no other automatic install), installing the versions the lockfile pins for
  that package and for every package it depends on, and SHALL NOT run package lifecycle scripts.
- DENOC-006: IF a remote module is not in the cache and cannot be fetched, THEN the kernel SHALL fail that
  cell with an error naming the URL, and the kernel SHALL stay usable. WHILE a remote module is in the cache,
  the kernel SHALL load it without network access.
- DENOC-007: WHEN a module imports JSON with `with { type: "json" }`, the kernel SHALL load it as Deno does.
  A dynamic `import()` with a literal specifier SHALL be fetched ahead like a static import, but a failure
  to fetch it SHALL fail only that `import()` when it runs, as in Deno. Symlinked project files SHALL be
  resolved and loaded like any other project file.

## The `Deno` namespace

- DENOC-008: The kernel SHALL provide a global `Deno` on Bun. Every supported `Deno` member
  SHALL match Deno for the input forms specified in the design, including return values, thrown error
  classes (`Deno.errors.*`, matched with `instanceof`) and side effects.
- DENOC-009: IF code calls a `Deno` member the kernel does not implement, THEN it SHALL throw an error that
  names the member and says it is not supported on the Bun kernel.
- DENOC-010: `Deno.jupyter.display`, `Deno.jupyter.broadcast`, `Deno.jupyter.md` and `Deno.jupyter.html`
  SHALL publish through the kernel's display and comm paths with the same message types Deno's kernel
  publishes.
- DENOC-011: Processes started with `Deno.Command` SHALL be descendants of the runtime, so BUNK-023 and
  BUNK-037 apply to them.
- DENOC-012: `Deno.exit(code)` SHALL end the runtime the way `process.exit(code)` does (BUNK-018).

## Interaction and libraries

- DENOC-013: `confirm()` and `prompt()` SHALL block the cell until the frontend answers through
  `input_request`, and SHALL return what Deno returns (`boolean`; `string | null`).
- DENOC-014: dax, imported as `jsr:@david/dax`, `https://deno.land/x/dax/...` or through an import-map
  alias, SHALL run on Bun in notebooks or helper modules for the members listed in
  `test/e2e_deno_online/dax-cases.json` (including `$` tagged templates, `$.raw`, `$.which`, `$.path`, `$.progress`,
  `$.withRetries`, `$.dedent` and the `$.log*` family). DENOC-016's scan SHALL fail on a dax member that
  no test covers.

## Kernel selection

- DENOC-015: WHEN the kernel is installed with `--as-deno`, it SHALL install a kernelspec named `deno` with
  language `typescript` that starts the Bun target in compat mode, so a notebook whose metadata names the
  `deno` kernelspec opens on Bun without edits. IF a `deno` kernelspec already exists, THEN the install
  SHALL refuse unless `--force` is given, and SHALL name the existing kernelspec's path. The install SHALL
  keep the replaced kernelspec, never overwrite that saved copy with its own kernelspec, and
  `uninstall --as-deno` SHALL put the saved kernelspec back.

## Verification

- DENOC-016: A Makefile target SHALL scan a collection of Jupyter notebooks and exit non-zero, listing each one, IF any
  `Deno` member, import scheme or global the corpus uses is not implemented by the kernel.
- DENOC-017: A Makefile target SHALL check every distinct Jupyter notebook in the collection: every import of every code cell,
  and every module those reach, SHALL resolve and transpile on the Bun kernel, without evaluating any of
  them.
- DENOC-018: For each `Deno` member the kernel implements, a differential test SHALL run the same code
  under Deno and under the Bun kernel, and SHALL compare return values, errors and side effects.
- DENOC-019: The notebook scan, import check, and prefetch targets SHALL NOT evaluate a cell from their
  input notebooks or any helper module those cells import. Every transpile and bundle step SHALL run
  with Bun macros disabled.

## Enabling

- DENOC-020: The kernel SHALL apply DENOC-001..014 only in compat mode, enabled by `--deno-compat` or by
  the `--as-deno` kernelspec. Outside compat mode the Bun kernel SHALL behave as before.
  In compat mode the runtime SHALL NOT load `.env` files or a project `bunfig.toml`, the environment seen
  by `Deno.env` and by child processes SHALL be the kernel's own environment, with no variables added or
  removed by the kernel, and `Deno.args` and `process.argv` SHALL carry no kernel arguments.
  Module code SHALL see `process.env.NODE_ENV` as the environment holds it.
- DENOC-022: WHILE in compat mode, IF the runtime's Bun version is not the version the tests pin, THEN the
  kernel SHALL refuse to start the runtime, naming both versions, unless started with
  `--allow-untested-bun`.
- DENOC-021: A Makefile target SHALL fetch into the cache every remote module a corpus needs, through the
  same resolution as DENOC-017 and without evaluating anything, so later runs work offline (DENOC-006).
  An opt-in target that may use the network SHALL run the dax forms of DENOC-014 against the real packages.

## Known limits

- Deno's permission flags (`--allow-*`) are not emulated; the Bun kernel runs with full permissions, like the Deno Jupyter kernel
  (`deno jupyter` grants all).
- Remote modules are trusted like any import; DENOC-003 is the integrity check, and only where a lockfile
  pins them.
- Differences left by Bun's bundler, documented not fixed: an anonymous `export default function` gets a
  generated name; top-level `const` becomes `var` and top-level `this` is `null`; assigning to a `const` is
  rejected when the module loads rather than when the line runs; `typeof require` is `"function"`.
  `import.meta.resolve` in a local module does not apply the import map, and the scan reports it.
- The Bun kernel's environment is the Jupyter server's environment. A Deno kernelspec that started Deno
  through a version-manager shim (for example mise) saw the variables that shim adds, such as tool
  directories at the front of `PATH`; `--as-deno` SHALL warn at install when the replaced kernelspec used
  such a shim.
- Unsupported members fail per DENOC-009; `Deno.startTls` is one of them.
- Deno's own module cache is not read. The first run on a machine needs the network, or DENOC-021's target.
- `Deno.Command` with `stdin: "inherit"` gives the child an empty stdin, because the runtime's stdin is the
  kernel's control pipe.
