# Deno Jupyter notebook compatibility on the Bun kernel: low-level design

Contract: [deno-compat-requirements.md](deno-compat-requirements.md) (DENOC-001..022 and Known limits).
Probes: Bun 1.4.5; Deno 2.1.10 (the Deno the installed `deno` kernelspec runs, the oracle) and 2.7.14 (on
`PATH`); macOS arm64. The probe scripts were throwaway and are not kept; the tables record what they showed.

Revision 3 (section 17) resolves the second review (N1-N16) and the spec's DENOC-022 and revised DENOC-007,
014, 015, 020 and BUNK-037. Where section 17 and an earlier section disagree, section 17 wins.

Revision 2: addresses the design review (H1-H5, M1-M13, L1-L9; resolution table in section 16) and the
spec's new DENOC-002 (remote → local, https → http), DENOC-005 (lock pins, no scripts), DENOC-019 (macros off),
DENOC-020 (compat mode only, no `.env`, untouched env) and DENOC-021 (prefetch, online dax).

Goal: run existing `deno jupyter` notebooks and the helper modules and libraries they import on the Bun
kernel without edits when they use supported features.

Design rules (same as the BUNK design):
- The simplest mechanism that meets the spec. No new runtime npm dependency: only Bun built-ins (`Bun.plugin`,
  `Bun.build`, `Bun.Transpiler`, `Bun.semver`, `Bun.spawn`) and `node:*`.
- Every magic value is a named constant (section 14).
- Never swallow an error; at least log it with the URL or member it concerns.
- Tag each DENOC id in a code comment where it is implemented (`// DENOC-003`).
- No test asserts on wall-clock time or sleeps to order events.
- `make verify` needs no network: tests use a local fixture HTTP server, an injected `fetch` for `https:`
  fixtures, and fixture caches. Internet access is only in opt-in targets.

---

## 0. Probes and evidence

Revision 1 probes (P1-P24), then revision 2 re-probes (R1-R12).

| # | Question | Probe | Result |
|---|---|---|---|
| P1 | Does Bun load `https:` or `jsr:` natively? | `bun --no-install native.mjs` | No. `https://…` → `ENOENT reading "https://…"`; `jsr:@std/yaml@1` → `Cannot find package 'jsr:@std'`. |
| P2 | Does a runtime `Bun.plugin` `onResolve` see scheme specifiers? | `p2/probe.mjs` | No. A catch-all `onResolve` never sees `https:`, `http:`, `jsr:`, `foo:`, `vfs:`; it sees bare and relative specifiers. |
| P3 | Relative imports inside a custom-namespace module | `p2/probe3.mjs` | Never reach `onResolve` (`Cannot find module './s.ts' imported from remote:https://…`). They must be rewritten before Bun parses the module. |
| P4 | Rewriting every specifier to an encoded bare form | `p2/probe4.mjs` | Works for `import()` from `eval` (cells), static imports, re-exports, TS, async `onLoad`, module identity. Remote JSON needs `export default <json>` with `loader:"js"` (`loader:"json"` fails in a namespace). |
| P5 | Which encoded shapes reach `onResolve` | `p5/names.mjs` | Only when the last path segment has a dot. `@cdpk-remote/<encodeURIComponent(url)>.js` reaches the plugin for every URL tried. Reviewer: 183-1283-char URLs, `%20`, `..%2F`, queries round-trip. Undocumented: tripwire test. |
| P6 | Is a failed plugin load retried? | `p5/retry2.mjs`, `p5/retry3.mjs` | **No.** After `onLoad` throws once, every later import of that module and its importers fails with the cached error; `onLoad` is not called again. |
| P7 | A precise rewriter without a new parser | `p5/rw.mjs` | `Bun.build` on one virtual entry with `onResolve` → `{path, external:true}` rewrites every specifier (static, `export from`, `export *`, `import()`, attributes kept) with Bun's parser. |
| P8 | Stack lines after rewrite | `p5/sm.mjs`, `p5/perf.mjs` | With `sourcemap:"inline"` the line is right; the map's `sources` path is doubled (`loc/loc/helper.ts`) and must be set to the module's path or URL. Cached std and dax modules rewrote successfully. |
| P9 | `import.meta` in remote modules | `p5/define.mjs` | `define: {"import.meta.url": "<url>", "import.meta.main": "false"}` replaces the expressions, not strings. |
| P10 | Import-map semantics (Deno oracle) | `cd p3 && deno run --no-lock --cached-only -A main.ts` | Deno expands each non-slash key whose value is `jsr:`/`npm:` into `key/` → `value/`; prefix keys and scopes work; resolution returns `jsr:/…` forms. Same table on 2.1.10 except `npm:/chalk@5/x` vs `npm:chalk@5/x` and the unmapped-bare error text. Offline (`--cached-only`). |
| P11 | Lockfile formats | Inspect `deno.lock` | Versions 2 through 5 use different shapes (section 4.3). Unparseable lockfiles fail closed (DENOC-003). |
| P12 | What lock hashes are | scratch `DENO_DIR` + compare | `remote[url]` = sha256 hex of the body (verified against fetched content). `jsr[pkg@v].integrity` = sha256 hex of the raw `<v>_meta.json`; its `manifest[path].checksum` = `sha256-<hex>` per file. |
| P13 | jsr package sources | `libs/info.json` | Served with specifiers unfurled (`jsr:/@std/fmt@1/colors`, `jsr:@david/which@~0.4.1`). |
| P14 | Deno's cache as a warm source | scratch `DENO_DIR` | Two undocumented formats (2.x `remote/…` with a `// denoCacheMetadata=` trailer; 1.x `deps/…` + `.metadata.json`). Not used (spec Known limits). |
| P15 | Remote headers | `curl -I` | Relative `location:` on deno.land unversioned URLs; `application/typescript`, `text/typescript`; raw.githubusercontent `text/plain` (extension decides). |
| P16 | dax on Bun with the shim | `p4/dax*.mjs` | jsr 0.42.0, deno.land 0.38.0 and 0.39.2 run the tested call forms. Needs `FsFile` as a class, stdout/stderr `isTerminal`/`rid`/`writable`, `Deno.Command(...).spawn()` with web streams. (This probe used a regex loader, not the `Bun.build` rewriter: the opt-in online dax target re-checks with the real loader.) |
| P17 | Third-party module initialization on the shim | `p4/libs.mjs` | A lockfile `redirects` entry pins an unversioned import before loading it. |
| P18 | `Deno.Command` vs `Bun.spawn` | `spawn.ts` (Deno 2.1.10 and 2.7.14), `spawn.mjs` | Same on both Denos: missing binary → sync `NotFound` (`output()` rejects), `EACCES` → `PermissionDenied`, bad cwd → `NotFound`, killed → `{code:143, signal:"SIGTERM", success:false}`. `Bun.spawn`/`spawnSync` throw synchronously with `code`; `node:child_process` reports asynchronously. |
| P19 | Deno shapes | `fi.ts`, `errs.ts` on 2.1.10 | 21-key `FileInfo`; `makeTempFile` in the temp dir directly, mode `0600`; 25 error classes. **2.1.10 differs from 2.7.14**: `readTextFileSync(dir)` throws plain `Error` code `EISDIR` (2.7: `IsADirectory`). |
| P20 | JSC messages for missing members | `jsc.mjs` | Three shapes (`… is not a function. (In …)`, `undefined is not an object (evaluating 'Deno.x.y')`, `… is not a constructor`). Superseded by stubs (D7). |
| P21 | Deno namespace size | `deno eval` | 111 members on 2.1.10, 117 on 2.7.14. |
| P22 | Deno's jupyter JS | `cli/js/40_jupyter.js` at v2.1.10 and v2.7.14 | `display`…`globalThis.Deno.jupyter` section identical (0 diff lines); ours matches it except `broadcast` is not `async`. |
| P23 | `deno jupyter --kernel --conn` | `--help` | Starts Deno's kernel directly; usable as the e2e oracle. |
| P24 | `dax-sh` | npm registry | No 0.38.0; not used. |
| R1 | `Bun.build` as scanner and rewriter in one pass | `r2/build.mjs` | Async `onResolve` works. It sees only imports that survive TS elision: from `import {a} from "https://h/a.ts"; import type {T} from "./t.ts"; import {u} from "https://h/unused.ts"; import {S} from "./types.d.ts"` (S used only as a type) it saw `["https://h/a.ts"]`. Side-effect-only JS imports are kept, as in Deno. |
| R2 | Macros | `r2/build.mjs` | With `macros: false`, `with { type: "macro" }` and `with { "type": "macro" }` both fail the build; the macro module's sentinel file is not written. Without it, `Bun.build` and `Transpiler.transformSync` run the macro. `bun --help`: `--no-macros` disables them "in the bundler, transpiler and runtime". |
| R3 | Files with no `import`/`export` | `r2/build.mjs` | `Bun.build` wraps them as CommonJS (`__commonJS`). Appending `\nexport {};` keeps ESM. |
| R4 | Free `exports`/`module` | `r2/exports.mjs` | In bundler output `typeof exports` becomes `typeof exports_x` = `"object"` (Deno, Bun-native: `"undefined"`); `define` does not change it. Appending `var exports, module;` at the end (hoisted, `undefined`) gives `"undefined"` with no line shift. It fails only if the module itself declares `let`/`const exports` (`r2/conflict.mjs`: `"exports" has already been declared`). Some modules use a UMD check. |
| R5 | Errors from async `onResolve` | `r2/throw.mjs` | With `throw: false`, `success:false` and `logs[0].message` is the thrown message (`cannot load https://h/a.ts: offline`). |
| R6 | The revised loader end to end | `r2/e2e.mjs` | Prepare session (worklist, commit at the end, discard on failure), one `Bun.build` per module, `onLoad` serving the in-memory snapshot: (1) child `b.ts` offline → error, **0 entries committed**; (2) retry after it comes back → loads; a remote cycle `a.ts ↔ b.ts` works; (3) editing the helper between `prepare` and `import` serves the prepared text (no internal error); (4) a redirect and its target are one instance; (5) the type-only `types.d.ts` is never loaded. `RegExp.escape` exists in Bun 1.4.5. |
| R7 | `.env` | `r2/envd` | Bun loads `.env` from its cwd (`{"t":"production"}`); `--no-env-file` → `{"t":null}`. Deno loads none. |
| R8 | Env Bun adds; env of spawned children | `env -i FOO=1 HOME=… bun -e …`; `r2/envd/col.mjs` | Bun adds nothing to `process.env` or a child's env. **`Bun.spawn` without `env` uses the startup environment**: after `delete process.env.FORCE_COLOR` a child still sees `FORCE_COLOR=1`. So "remove what the kernel added" at runtime cannot work; the runtime must start with the kernel's environment unchanged. Bootstrap's `Console` and `inspect` already set colours explicitly (`colorMode: true`, `colors: true`), so `FORCE_COLOR` is not needed for kernel output. |
| R9 | `Bun.spawn({env})` replaces the env | `p5-env.mjs` | Bun: `PATH=/usr/gnu/bin:/usr/local/bin:/bin:/usr/bin:. HOME=unset X=1`; Deno merges (`PATH=set HOME=… X=1`). |
| R10 | `bun add --ignore-scripts` | `bun add --help` | "Skip lifecycle scripts for all packages, including the project's package.json and trusted dependencies". |
| R11 | Remote → local in Deno 2.1.10 | `r3/` (local `http.server`) | `file:` URL from a remote module: `Remote modules are not allowed to import local modules. Consider using a dynamic import instead.` An absolute path (`/x/local.ts`) resolves against the remote URL (fetches `http://host/x/local.ts`), not the disk. |
| R12 | The oracle Deno | installed `deno` kernelspec | Its `argv[0]` is a Deno 2.1.10 binary that exists and runs. |

---

## 1. Decisions

### D1. Loading: runtime `Bun.plugin` serving modules rewritten by one `Bun.build` pass (DENOC-002, 004)

Every module that can contain a Deno-style specifier (project files under the config directory, outside
`node_modules`, and every remote module) is served by the plugin's `onLoad` from an in-memory snapshot made by
`prepare` (D2). The snapshot is the module's source passed once through `Bun.build`:

- one virtual entry (namespace `deno-src`, path = module id), `target: "bun"`, `format: "esm"`,
  `macros: false` (DENOC-019), `throw: false`, `sourcemap: "inline"` (then `sources` set to the module's path or
  URL, P8), loader by media type (`ts`, `tsx`, `js`, `jsx`);
- the source gets `\nexport {};\n` appended (stays ESM, R3) and, only when it contains `typeof exports` or
  `typeof module`, `var exports, module;` too (R4); if that build fails with a redeclaration, it is retried
  without the `var` suffix;
- remote modules get `define: {"import.meta.url": url, "import.meta.main": "false", "import.meta.filename":
  "undefined", "import.meta.dirname": "undefined"}` (Deno gives `undefined` for remote filename/dirname, L6);
- an async `onResolve({filter: /.*/})` that is both the dependency scanner and the rewriter: it sees exactly the
  imports that survive TS elision (R1), resolves each (D3-D5, D8), and returns `{path: target, external: true}`:

| Specifier resolves to | Emitted target |
|---|---|
| local file (from a local module) | absolute path |
| `https:`/`http:` URL, or a jsr file | `@cdpk-remote/<encodeURIComponent(finalUrl)>.js` (P5) |
| `npm:` | absolute path from the npm install (D8) |
| `node:`, `bun:`, bare not in the import map | unchanged (Bun resolves it) |

Resolution rules enforced in `onResolve` (DENOC-002, L1, R11): a remote referrer may not import a `file:` URL
(error text as Deno: `Remote modules are not allowed to import local modules. Consider using a dynamic import
instead.`); an absolute path or relative specifier in a remote module resolves against the remote URL; an
`https:` referrer may not import an `http:` URL (`Modules imported via https are not allowed to import http
modules.`). Both are checked after import-map and redirect resolution.

The runtime plugin then has one `onResolve({filter: /^@cdpk-remote\//})` (decode → namespace `deno-remote`) and
two `onLoad`s (`deno-remote`, and project files via a regex built with `RegExp.escape(configDir + "/")` that
excludes `/node_modules/`, M3). Both return the snapshot, `loader: "js"`.

Rejected alternatives (evidence in rev 1): native support (P1); `onResolve`-only (P2, P3); bundling per cell
(breaks module identity); files on disk (still needs rewriting, wrong `import.meta.url`); a hand-written or
vendored import lexer (more code or a dependency); `Bun.Transpiler.scanImports` as a second scanner (lists
type-only and unused imports that Deno and `Bun.build` drop, M1); `module.register` (stub on Bun).

**Innovation token (the only one)**: `Bun.build` as the per-module scanner and rewriter, relying on undocumented
Bun behaviour: the bare-specifier heuristic (P5), cached load failures (P6), and the bundler-output details R3,
R4. Each is pinned by a tripwire test that fails on a Bun upgrade.

Known bundler differences from Deno that remain (documented in known-gaps, covered by tripwires):
`export default function () {}` gets `.name` `<file>_default` (Deno: `default`); top-level `const`/`let`
become `var` (Bun-native ESM has the same `const` note); top-level `this` is `null` (Bun-native too).

### D2. `prepare`: a transactional, serialized session before any `import()` (H2, M1, M2)

Bun caches a failed load forever (P6), so everything that can fail for network, integrity or resolution reasons
happens in `prepare(specifier, referrer, {signal})`, before Bun sees the module:

1. Sessions are serialized by a promise-chain mutex (cells already run one at a time; this covers comm handlers
   and dynamic `__cdpk.import`). No two sessions interleave, so there is no cross-session waiting or deadlock.
2. A session has its own `Map<id, Snapshot>` and a worklist. The root is resolved; then until the worklist is
   empty: take a module, skip it if it is in the global `complete` map or already in the session (cycle-safe),
   read or fetch its bytes (verified, D5), run the D1 build (its `onResolve` resolves and, for remote targets,
   fetches each dependency, so redirects and media types are known), store the snapshot, push its dependencies.
3. Only when the worklist empties without error are all session snapshots copied into `complete` (commit).
   Any error or abort (the cell's `jupyter.signal` is passed to every `fetch`, so an interrupt cancels it)
   discards the session: nothing partial is recorded, and running the cell again starts afresh (DENOC-006). R6
   step 1-2 shows this.
4. `__cdpk.import` then calls `import(target, options)`. `onLoad` returns the committed snapshot: the exact bytes
   that were integrity-checked and scanned. A file edited between `prepare` and load is served as prepared
   (R6 step 3); a file edited after it was loaded is not reloaded (Deno caches modules the same way).
5. An `onLoad` for a project file with no snapshot (reached only by a non-literal dynamic `import()` or by
   `require`) runs a `prepare` session for that file inside `onLoad` and serves the result.
   If that fails, Bun caches the failure (P6) until the runtime restarts: documented known gap.

The DENOC-017 checker and DENOC-021 prefetcher run sessions 1-3 only and never call `import()`.

### D3. Import map: our resolver, following Deno (DENOC-001)

`runtime/deno-import-map.mjs` implements the WICG algorithm and Deno's extensions:

- `imports` and `scopes`; keys are normalized as specifier keys: a key that parses as a URL or as a
  relative/absolute path (resolved against the config's URL) is a URL-like key, otherwise bare. A specifier is
  first resolved to a URL if it is relative/absolute/URL (against the referrer), then matched against URL-like
  keys; bare specifiers match bare keys (M9).
- Scope keys are URLs resolved against the config's URL; a scope applies when the referrer equals the key or the
  key ends in `/` and prefixes the referrer; most specific scope first, then `imports`; longest key prefix wins.
  A scope keyed by an exact remote module URL matches that module as referrer (M9).
- Deno extension: each non-slash key whose value starts `jsr:` or `npm:` also gets `key/` → `value/` (P10).
- Results `jsr:/…` and `npm:/…` are normalized to `jsr:…`/`npm:…`.
- Order of application for a specifier: import map → lockfile `redirects` → HTTP redirects (M9).
- An unmapped bare specifier falls through to Bun (unchanged), not to Deno's error.

The map comes from the config the host already finds (`findDenoConfig`, AUDITFIX trust checks), or the file named
by its `importMap` field.

### D4. `jsr:` via jsr.io files (DENOC-004)

As rev 1 (fidelity, checkable integrity; npm.jsr.io stays the path outside compat mode, DENOC-020), plus:

- `parseJsrSpecifier` accepts `jsr:` and `jsr:/`; scope and name must match `^[a-z0-9][a-z0-9-]{0,63}$`, else
  `TypeError` naming the specifier (L2; they become path segments of the jsr cache).
- Lock lookup key normalization (M6): `jsr:@scope/name@<range>` with a missing range written as `*`; v3 locks
  key unranged specifiers without `@*` (`"jsr:@david/dax": "jsr:@david/dax@0.41.0"`), v4/v5 with it
  (`"jsr:@david/dax@*": "0.42.0"`), and `parseDenoLock` normalizes both to the `@*` form.
- Version: the lock pin if any; else the highest non-yanked version in `meta.json` satisfying the range
  (`Bun.semver`), prereleases only if the range names one, `*` = all stable; no match → error naming the
  specifier and the versions seen.
- `exports` subpath → file; then a remote module whose bytes must match the manifest checksum.
- Registry URL from Deno's `JSR_URL` (default `https://jsr.io/`).

### D5. Lockfile (DENOC-003)

- Formats v2-v5 normalized (section 4.3). Lock path: `deno.lock` beside the config, or the config's `lock`
  (string, `{path}`), none for `lock: false`.
- Read per prepare session, re-parsed when its `mtime` or size changed since the last read (L3), so a
  `git pull` is seen and a transient bad read is not sticky.
- Unknown version or parse failure: every remote and `jsr:` import in that project fails with
  `cannot use lockfile <path>: <reason>` (fail closed). Local-only imports still work.
- `redirects[url]` applied before fetching. `remote[finalUrl]` → body sha256 must match. jsr: version meta sha256
  must match `jsr[pkg@v].integrity`; every jsr file must match its manifest checksum (always).
- A cached body that fails its check is treated as a miss and fetched once; a fetched body that fails is an
  error `integrity check failed for <url>: lockfile has <h1>, got <h2>`.
- Never written (spec). Test: bytes and mtime unchanged after loading unlocked modules.
- Unlocked URLs, including mutable URLs, behave as in Deno: the first fetch is cached and reused
  with no revalidation. Documented in
  known-gaps; the checker lists every unlocked remote URL as an informational line (L7).

### D6. Cache (DENOC-006)

Own content-addressed cache (section 4.1); Deno's cache not read (spec Known limits). A cached URL is used
without network; unversioned URLs keep their cached redirect; jsr `meta.json` is refetched only when the cached
copy has no satisfying version.

### D7. The `Deno` shim: implemented members plus throwing stubs for the rest (DENOC-008, 009, M12)

- Implemented members: see section 6.
- **Every other member Deno has gets a stub** (M12), generated from the oracle Deno's member list (section 6.4):
  a function that throws `new Deno.errors.NotSupported("Deno.<path> is not supported on the Bun kernel")`; a class
  whose constructor throws the same (so `extends Deno.X` at module init still works); nested namespaces stubbed
  the same way (`Deno.permissions.revoke`, …). The thrown error names the member even when called through an
  alias (`const { serve } = Deno; serve()`), which message rewriting could not do.
- No Proxy (completion and side-effect-free inspection can't read through one, #132). Stubs are ordinary own
  properties, so `Object.keys(Deno)` lists them, as in Deno.
- Consequence: `typeof Deno.serve === "function"` is now true, as in Deno, so library feature tests take their
  Deno branch; if that branch calls a stub, the error names the member (DENOC-009). `deno-libs-smoke` and the
  online dax target cover library calls that could hit a stub.
- Node `--deno-compat` keeps today's absent members and `explainMissing` (outside DENOC scope); the stubs are
  enabled by `createDenoShim({stubUnsupported: true})`, which the Bun compat bootstrap passes.

### D8. `npm:` (DENOC-005, H3, M13)

In compat mode `npm:` in cells and modules goes through `prepare`: the version is the lock pin for
`npm:<name>@<range or *>` (peer suffix `_…` stripped) when the lock has one, else the range as written; then
`ensureInstalledAsync({name, range: pinnedOrRange}, "bun", {lockFile, ignoreScripts: true})`, i.e.
`bun add --exact --ignore-scripts` (R10). `installCommand` gains the `ignoreScripts` option; it is passed only in
compat mode (DENOC-020: outside compat mode installs are unchanged). npm package files are loaded natively by
Bun and not walked. The checker and prefetcher install the same way.

### D9. dax: Deno source on the shim (DENOC-014, M7)

As rev 1 (P16). No vendored fixture; dax is exercised only by the opt-in online target (DENOC-021), run inside
the real kernel with the real loader.

### D10. `Deno.jupyter` (DENOC-010)

`Deno.jupyter` = `jupyter.namespace` with `broadcast` returning a resolved Promise (P22). Message types already
match Deno's (P22: the jupyter JS is identical in 2.1.10 and 2.7.14). Verified kernel-to-kernel (section 9.4).

### D11. Child processes and the environment (DENOC-011, 020, H4, M4, M5)

- `Deno.Command` runs on `Bun.spawn`/`Bun.spawnSync`, not `detached`, so children stay in the runtime's process
  group (BUNK-023, 037).
- `env`: `clearEnv ? {...opts.env} : {...process.env, ...opts.env}` (Deno merges, Bun replaces, R9); `env` is
  always passed explicitly, because Bun's default is the startup env (R8). `cwd`, `args`, `clearEnv`, `env`,
  `stdin`, `stdout`, `stderr`, `signal` (AbortSignal → kill) are supported; `uid`, `gid`, `windowsRawArguments`
  throw `TypeError` naming the option.
- `stdin: "inherit"` → `"ignore"` (spec Known limits: the runtime's stdin is the kernel's control pipe).
- Runtime environment in compat mode (DENOC-020): the Bun runtime is spawned with the host's `process.env`
  **unchanged** (no `FORCE_COLOR`, `NO_COLOR` kept, no `CDPK_*`), plus `--no-env-file` (R7) and `--no-macros`
  (R2). Kernel settings that today travel in the env (`CDPK_VERSION`, compat flag, config path) travel as one
  argv value: `bootstrap.mjs --cdpk-config <base64url(JSON)>`. Kernel output colours are unaffected (R8:
  bootstrap's console and inspect force colours themselves). `Deno.args` stays `[]`. Outside compat mode the
  launch is unchanged.

### D12. Mode switch and kernelspec (DENOC-015, 020, L4)

- Compat mode only with `--deno-compat` (now accepted for `--runtime bun`) or the `--as-deno` kernelspec.
  Outside it: no plugin, no `Deno` global, `jsr:` via npm.jsr.io, `.env` loading and env as today.
- `install --runtime bun --as-deno` writes kernelspec `deno` (section 7). Before writing, it searches every
  Jupyter kernel directory in Jupyter's search order (`JUPYTER_PATH` entries, the user data dir, the
  environment's and system data dirs); if any `deno` kernelspec exists (ours included), install refuses with
  `kernelspec "deno" already exists at <path>; pass --force to replace it` (exit 2). With `--force` it writes to
  the user data dir and records the replaced spec's `argv` in `metadata.replaced` (used by the oracle, section 9.0);
  if the existing one is on a higher-priority path than the user data dir, it still refuses, naming that path,
  because ours would be shadowed.

---

## 2. Data flow

```
cell: import { run } from "lib/helper.ts"
host  transformCellForEval → await __cdpk.import("lib/helper.ts")
runtime (bun --no-install --no-env-file --no-macros bootstrap.mjs --cdpk-config …)
  __cdpk.import(spec, opts)
    target = await loader.prepare(spec, replUrl, {signal})      // session: may throw; nothing committed then
       root: import map → /proj/lib/ts/helper.ts
       Bun.build(helper.ts): onResolve sees "https://deno.land/x/dax@0.39.2/mod.ts", "./shell.ts", "npm:yaml"
         → lock redirect → cache/fetch → verify → emit @cdpk-remote/….js; push to worklist
       … until the worklist is empty → commit all snapshots
    return import(target, opts)
  plugin onLoad(/proj/lib/ts/helper.ts) → committed snapshot
  plugin onResolve("@cdpk-remote/…mod.ts.js") → {namespace: deno-remote, path: url} → onLoad → snapshot
```

---

## 3. Module and file layout

Runtime files stay free of npm imports (they may run from a JSR install).

| File | Kind | Ids | Content |
|---|---|---|---|
| `runtime/deno-import-map.mjs` (+ `.d.mts`) | new, pure | 001 | parse, normalize keys, expand, scopes, `resolveImport` |
| `runtime/deno-lock.mjs` (+ `.d.mts`) | new, pure | 003, 004, 005 | `parseDenoLock` v2-v5 → `DenoLock`; key normalization |
| `runtime/deno-jsr.mjs` (+ `.d.mts`) | new, pure | 004 | `parseJsrSpecifier` (validated), `pickVersion`, `resolveExport` |
| `runtime/deno-remote.mjs` (+ `.d.mts`) | new, Node+Bun | 002, 003, 006 | `createRemoteStore`: fetch (injectable), redirects, media type, cache, checks |
| `runtime/deno-loader.mjs` (+ `.d.mts`) | new, Bun | 001, 002, 004-007, 019 | sessions, `Bun.build` pass, remote/local rules, plugin |
| `runtime/deno-members.mjs` (+ `.d.mts`) | new, generated | 008, 009, 016, 018 | `DENO_MEMBERS` (oracle Deno), `DENO_ONLY_GLOBALS`, `IMPLEMENTED_MEMBERS` |
| `runtime/deno-command.mjs` (+ `.d.mts`) | new, Bun | 008, 011, 020 | `Command`, `ChildProcess` |
| `runtime/deno-compat.mjs` | changed | 008, 009, 010, 012 | section 6; `stubUnsupported` |
| `runtime/node-hooks.mjs` | changed | 005 | `installCommand(…, {ignoreScripts})`; `ensureInstalled*` pass it through |
| `runtime/bootstrap.mjs` | changed | 001, 008, 010, 020 | read `--cdpk-config`; compat: shim with stubs and `Command`, loader `install()`, `__cdpk.import` → `prepare` + `import` |
| `src/bun-target.ts` | changed | 020 | `bunLaunchCommand(bootstrap, exe, {compat, config})`: compat adds `--no-env-file --no-macros`, unchanged env, `--cdpk-config` |
| `src/kernel.ts` | changed | 001 | load the Deno project for bun in compat mode; pass it to `BunTarget.launch` |
| `src/main.ts` | changed | 015 | `--deno-compat` for bun; `--as-deno`; `--force`; kernelspec search |
| `src/package.ts` | changed | | new runtime files in `RUNTIME_FILES` |
| `src/transform.ts` | changed | 017 | export `cellImportSpecifiers(code, options)` |
| `scripts/deno-oracle.mjs` | new | 018, M8 | find the oracle Deno (section 9.0); prints path and version |
| `scripts/deno-members.mjs` | new | 009, 016 | regenerate `runtime/deno-members.mjs` from the oracle |
| `scripts/deno-corpus-scan.mjs` | new, Bun | 016, 019 | section 8.1 |
| `scripts/deno-corpus-check.mjs` | new, Bun | 017, 019, 021 | section 8.2 (`--prefetch`) |
| `scripts/spec-coverage.mjs` | changed | all | id prefix from the spec |
| `test/deno-fixture-server.ts` | new | | local HTTP server; fake `https:` fetch |
| `test/fixtures/deno-remote/**`, `test/fixtures/deno-corpus/**` | new | | fixtures (section 8.3) |
| `test/deno-diff/cases/*.ts`, `run-deno.ts`, `run-bun.mjs` | new | 008, 018 | differential cases |
| `test/deno-*.test.ts` | new | section 11 | node:test; Bun parts via a `bun` subprocess |
| `test/e2e_deno/*.py` | new | 001, 006, 009-013, 015, 018, 020, 021 | jupyter_client e2e, Bun compat kernel vs oracle `deno jupyter` |
| `test/e2e_deno_online/test_dax.py` | new, opt-in | 014, 021 | real dax packages through the real kernel |
| `Makefile` | changed | 016-018, 021 | section 8.5 |
| `docs/IMPLEMENTATION.md`, `docs/integration-bun.md`, `docs/known-gaps.md` | changed | | status, user docs, gaps |

---

## 4. Data formats

### 4.1 Cache (DENOC-006)

Root `$XDG_CACHE_HOME/cdp-kernel/deno` (default `~/.cache/cdp-kernel/deno`); `CDPK_DENO_CACHE_DIR` overrides.

```
<root>/v1/
  blobs/<sha256-hex>                     body bytes; immutable; tmp + rename
  urls/<sha256-hex of the URL>.json      one per requested URL
  jsr/<scope>/<name>/meta.json           raw package meta (scope/name validated, L2)
```

`urls/*.json`: `{"url", "status": 302, "location"}` or
`{"url", "status": 200, "contentType", "typesUrl": null, "sha256"}`. Only 200/3xx cached. Concurrent kernels
write identical content; last rename wins. A blob whose hash doesn't match its name is deleted and refetched. A
cache entry that can't be read is logged with its path and treated as a miss.

### 4.2 Media type

From `content-type`: TypeScript (`application/typescript`, `text/typescript`, `video/mp2t`,
`application/x-typescript`), TSX (`text/tsx`), JavaScript (`application/javascript`, `text/javascript`,
`application/ecmascript`), JSX (`text/jsx`), JSON (`application/json`). For `text/plain`,
`application/octet-stream` or none: the final URL's extension (`.ts .mts .cts` → ts, `.tsx` → tsx (L8),
`.js .mjs .cjs` → js, `.jsx` → jsx, `.json`, `.d.ts`/`.d.mts` → dts: an empty module). Otherwise an error naming
URL and type. JSON → `export default <parsed>;` (P4).

### 4.3 Normalized lockfile

```ts
interface DenoLock {
  path: string; mtimeMs: number; size: number;
  version: "2" | "3" | "4" | "5";
  remote: Map<string, string>;        // final URL → sha256 hex
  redirects: Map<string, string>;     // URL → URL
  jsrIntegrity: Map<string, string>;  // "@scope/name@1.2.3" → sha256 hex of version meta
  jsrPins: Map<string, string>;       // "jsr:@scope/name@<range|*>" → "1.2.3"
  npmPins: Map<string, string>;       // "npm:name@<range|*>" → "1.2.3" (peer suffix stripped)
}
```

v2 `{remote}`; v3 `{packages: {specifiers: {"jsr:x[@r]": "jsr:x@v", "npm:y[@r]": "npm:y@v[_peer]"}, jsr, npm},
redirects, remote}`; v4/v5 `{specifiers: {"jsr:x@r|*": "v", "npm:y@r|*": "v[_peer]"}, jsr, npm, redirects,
remote}`.

### 4.4 Encoded remote specifier

`"@cdpk-remote/" + encodeURIComponent(finalUrl) + ".js"`; produced only by the D1 pass.

### 4.5 Snapshots

```ts
interface Snapshot {
  id: string;                        // absolute path, or final remote URL
  kind: "file" | "remote";
  url: string;                       // base for its relative specifiers
  contents: string;                  // the D1 output served by onLoad
  deps: Map<string, string>;         // specifier as written → emitted target (diagnostics, checker report)
  lockedSha256: string | null;       // remote: the lock hash it was checked against (checker report)
}
```

`complete: Map<id, Snapshot>` lives for the runtime's life.

---

## 5. Interfaces

```ts
// runtime/deno-import-map.mjs  (DENOC-001)
export interface ImportMap { imports: Entry[]; scopes: { scope: string; imports: Entry[] }[] } // sorted, longest first
export function parseImportMap(json: unknown, configUrl: string): ImportMap;  // TypeError naming the bad key
export function resolveImport(map: ImportMap, specifier: string, referrer: string): string | null; // null: not mapped

// runtime/deno-lock.mjs  (DENOC-003, 004, 005)
export function parseDenoLock(text: string, path: string, stat: { mtimeMs: number; size: number }): DenoLock;
export function lockKey(scheme: "jsr" | "npm", name: string, range: string | null): string;  // range ?? "*"

// runtime/deno-jsr.mjs  (DENOC-004)
export function parseJsrSpecifier(spec: string): { scope: string; name: string; range: string | null; subpath: string };
export function pickVersion(meta: JsrPackageMeta, range: string | null, semver: Semver): string | null;
export function resolveExport(versionMeta: JsrVersionMeta, pkg: string, subpath: string): string;

// runtime/deno-remote.mjs  (DENOC-002, 003, 006)
export function createRemoteStore(o: { cacheDir: string; lock: () => DenoLock | null; fetch?: typeof fetch;
  log: (line: string) => void }): {
  get(url: string, opts: { signal?: AbortSignal }): Promise<{ requestedUrl: string; finalUrl: string;
    bytes: Uint8Array; sha256: string; mediaType: MediaType }>;
};

// runtime/deno-loader.mjs  (Bun)
export function createDenoLoader(o: {
  configPath: string | null; importMap: ImportMap | null; lockPath: string | null;
  store: RemoteStore; jsrUrl: string;
  npm: { ensure(pkg: { name: string; range: string }, o: { ignoreScripts: true }): Promise<string> }; // → file path
}): {
  prepare(specifier: string, referrer: string, opts?: { signal?: AbortSignal }): Promise<string>; // importable target
  committed(): ReadonlyMap<string, Snapshot>;
  install(): void;                                                    // Bun.plugin, once; compat runtime only
};

// runtime/deno-command.mjs  (DENOC-008, 011, 020)
export class Command { constructor(cmd: string | URL, opts?: CommandOptions); spawn(): ChildProcess;
  output(): Promise<CommandOutput>; outputSync(): CommandOutput }
export class ChildProcess { readonly pid: number; readonly status: Promise<CommandStatus>;
  readonly stdin: WritableStream<Uint8Array>; readonly stdout: ReadableStream<Uint8Array>;
  readonly stderr: ReadableStream<Uint8Array>; output(): Promise<CommandOutput>; kill(signo?: string): void;
  ref(): void; unref(): void }

// runtime/deno-compat.mjs
export function createDenoShim(o: { jupyter: object; stubUnsupported?: boolean; command?: typeof Command }): DenoShim;

// src/transform.ts  (DENOC-017)
export function cellImportSpecifiers(code: string, options?: CellTransformOptions): { specifier: string; attributes?: Record<string, string> }[];
```

Errors name the URL, path or member: resolution `TypeError` (as Deno); fetch `TypeError("cannot load <url>:
<cause>", {cause})`; integrity plain `Error("integrity check failed for <url>: …")`; lockfile
`Error("cannot use lockfile <path>: …")`.

---

## 6. The `Deno` shim (DENOC-008..012)

Target behaviour: the oracle Deno (2.1.10 here, section 9.0). Every implemented member has a differential case
(section 9.1) and an in-kernel case (section 9.4).

### 6.1 Tier A: notebook and helper APIs

| Member | Example inputs | Implementation and Deno semantics |
|---|---|---|
| `writeTextFile` | `(path, string)` | options `append`, `create` (false → `NotFound` if missing), `createNew` (`AlreadyExists`), `mode`. |
| `makeTempFile` / `makeTempDir` | `({prefix, suffix})` | File directly in `dir ?? TMPDIR ?? os.tmpdir()`, `prefix + 16 hex + suffix`, `wx`, `0o600`; dir `0o700`. |
| `env.get/has/set/delete/toObject` | names | `TypeError` for empty key or one containing `=`/NUL (and NUL in a value); missing → `undefined`. Reads the runtime's env, which is the kernel's own (D11). |
| `stat`, `statSync`, `lstat`, `lstatSync` | path | 21-key `FileInfo` (P19), `Date` times or `null`. |
| `errors.*` | `instanceof Deno.errors.NotFound` | 25 classes (P19); errno map as rev 1 (`ENOENT, ESRCH → NotFound`, `EACCES, EPERM → PermissionDenied`, `EEXIST → AlreadyExists`, `ENOTDIR → NotADirectory`, `ECONNREFUSED → ConnectionRefused`, …); **`EISDIR` stays a plain `Error` with `code` on the 2.1 oracle** (P19); others (`ENOTEMPTY`) plain `Error` with `code`. The errno table is a constant checked by the differential cases. |
| `mkdir`, `readTextFile(Sync)`, `remove`, `chmod` | paths and options | rev 1 semantics (`mode` passed; U+FFFD decode; non-recursive dir remove gives `ENOTEMPTY`). |
| `open` | `(p, {read: true})` | `FsFile` (6.3). |
| `Command`, `ChildProcess` | `spawn()`, `output()`, `outputSync()`; piped/null/inherit; `kill`, `status`, `pid`; `env: {PATH: …}` | D11; defaults `spawn()` all `inherit`, `output*()` stdout/stderr `piped`; sync spawn errors mapped (P18); killed → `code = 128 + signo`; `stdout`/`stderr` getters throw `TypeError` when not piped; `stdin` a `WritableStream` over Bun's `FileSink`. |
| `connect` | `({hostname, port})`, `close()` | `node:net`; `Conn` with `read`, `write`, `close`, `readable`, `writable`, `localAddr`, `remoteAddr`, `setNoDelay`, `setKeepAlive`. |
| `kill` | `(pid, signal)` | `process.kill`, errors mapped. |
| `exit` | `(code)` | `process.exit(code ?? Deno.exitCode)` (DENOC-012 → BUNK-018). |
| `args` | `parseArgs(Deno.args)` | `[]`. |
| `jupyter` (+ `display`, `broadcast`, `md`, `html`) | `broadcast("display_data", {data, metadata, transient})` | D10. |

### 6.2 Tier B: library APIs

As rev 1: `build` (Deno triple format), `version`, `pid`, `ppid`, `noColor` (from the untouched env),
`inspect`, `execPath`, `cwd`, `chdir`, `consoleSize` (TTY size, else `Error` code `ENOTTY`, as Deno), `isatty`,
`stdin` (`isTerminal`, `read`, `readSync`, `readable` empty; `setRaw` → `NotSupported` naming it), `stdout`/
`stderr` (`isTerminal`, `write`, `writeSync`, `writable`; through `process.stdout.write`, keeping fd 3 order),
`permissions.*` → `granted`, `PermissionStatus`, `SeekMode`, `FsFile`, `create`, `copyFile(Sync)`,
`readDir(Sync)`, `rename(Sync)`, `realPath(Sync)`, `readFile(Sync)`, `writeFile(Sync)`, `symlink(Sync)`,
`link`, `readLink(Sync)`, `utime`, `mkdirSync`, `removeSync`, `chmodSync`, `chown`, `uid`, `gid`, `hostname`,
`osRelease`, `unrefTimer`/`refTimer` (no-ops), `exitCode`, `mainModule` (cell `replUrl`),
`add/removeSignalListener`. Everything else in `DENO_MEMBERS`: a throwing stub (D7), `startTls` included (spec
Known limits).

### 6.3 `FsFile`

A class; instances from `open`/`create` wrap a `FileHandle` plus the fd for sync calls (`read(Sync)`,
`write(Sync)`, `seek(Sync)`, `stat(Sync)`, `truncate`, `sync`, `close`, `readable`, `writable`, `isTerminal`,
`[Symbol.dispose]`). Methods Deno has that we don't (`lock`, `utime`, `setRaw`, …) are stubs per D7.

### 6.4 Generated lists

`scripts/deno-members.mjs` runs the oracle Deno (`deno eval`) to list `Object.getOwnPropertyNames(Deno)` and
nested namespaces and `FsFile.prototype`, and Deno-only globals (`Object.getOwnPropertyNames(globalThis)` in
Deno minus Bun's, for the scanner, L5), and writes `runtime/deno-members.mjs` with the oracle version in a header.
A unit test fails if `IMPLEMENTED_MEMBERS` and the shim's real (non-stub) members differ.

---

## 7. Kernel and CLI (DENOC-015, 020)

- `--deno-compat` accepted for `--runtime bun`; `install --runtime bun --as-deno` implies it and writes
  `{argv: [… "kernel", "--runtime", "bun", "--deno-compat", "--conn", "{connection_file}"],
  display_name: "Deno (cdp-kernel, Bun)", language: "typescript", interrupt_mode: "message",
  metadata: {runtime: "bun", denoCompat: true, asDeno: true, replaced?: {path, argv}, …}}`.
- Refusal and `--force` per D12. `--as-deno` with another runtime or with `--name` is a usage error.
- Compat kernel: `loadDenoProject(notebookDir)` for bun, transform options from it,
  `BunTarget.launch(events, {checkpoints, compat: {configPath}})` → D11 launch; language service gets
  `untypedGlobals: ["Deno"]`.

---

## 8. Verification targets (DENOC-016, 017, 019, 021)

### 8.1 `make deno-corpus-scan CORPUS=<dir>` (DENOC-016)

`bun --no-install --no-env-file --no-macros scripts/deno-corpus-scan.mjs <dir> [--json <out>]`, read-only:

1. Find `.ipynb` (skip `node_modules`, `.git`, build dirs) with `metadata.kernelspec.name == "deno"`; parse
   failures are findings.
2. Per code cell: magics are findings; imports via `cellImportSpecifiers`; then
   `new Bun.Transpiler({loader: "ts", macro: false}).transformSync` (types gone) and scan the JS for
   `Deno(\.[\w$]+)+`, indirect access (`Deno[`, `= Deno` destructuring or aliasing, `globalThis.Deno`), free uses
   of `DENO_ONLY_GLOBALS` (incl. `confirm`, `prompt`, `alert`, `localStorage`), `import.meta.<x>` (L5).
3. Local helper modules are walked with the import map and relative resolution only (no network; remote,
   `jsr:`, `npm:` targets recorded by scheme) and scanned the same way.
4. Compare with `IMPLEMENTED_MEMBERS`, `SUPPORTED_SCHEMES`, `SUPPORTED_GLOBALS` (`confirm prompt`),
   `SUPPORTED_IMPORT_META` (`url main dirname filename resolve`). Indirect `Deno` access is reported as
   unverifiable (exit 1).
5. One line per unsupported item (count, first file); exit 1 if any.

### 8.2 `make deno-corpus-check CORPUS=<dir>` (DENOC-017) and `make deno-prefetch CORPUS=<dir>` (DENOC-021)

`bun --no-install --no-env-file --no-macros scripts/deno-corpus-check.mjs <dir> [--prefetch]`. Network or a warm
cache; never in `make verify`.

1. Discover notebooks; dedupe by (config path, code-cell contents).
2. Per notebook: load the project as the kernel does; create a loader (no `install()`).
3. Per cell: `transformCellForEval` must succeed; `prepare` each import specifier with the kernel's referrer
   (`Bun.build` with `macros: false`; npm with `--ignore-scripts`).
4. Report `OK` per notebook or each failure (`<notebook> cell <n>: <specifier>: <error>`); then one
   informational line per remote URL with no lock entry (L7); exit 1 on any failure.

`--prefetch` (DENOC-021) uses the real cache dir (the plain check uses it too, so it is the same run) and then
re-runs step 3 for every notebook with `fetch` replaced by one that throws, proving each graph loads offline;
any offline failure is reported and exits 1.

DENOC-019: the scripts import only repo modules; corpus code reaches only `fetch`, `Bun.Transpiler` and
`Bun.build`, all with the API options `macro: false`/`macros: false` (on Bun 1.4.5 the `--no-macros` flag covers
only the runtime transpiler, not `Bun.build`/`Bun.Transpiler`: tripwire), processes started with `--no-macros`; npm installs run no
scripts; no `import()` of a corpus module exists in either script (a test greps the two files for `import(`
outside repo-relative literals and fails on any).

### 8.3 Fixture corpus (offline)

`test/fixtures/deno-corpus/`: `deno.json` (prefix aliases, a `jsr:` non-slash key, a URL-keyed scope), locks
generated by the test (v3 and v4 variants), helpers with local, remote (fixture server and fake-https fetch),
`jsr:`, `npm:` (fake installer) and JSON imports, notebooks using every supported construct, one notebook with an
unsupported member, scheme, global and an indirect `Deno` access, and `sentinel.ts`, imported by a notebook,
whose top level writes a sentinel file and which also contains a macro import (`with { "type": "macro" }`) of a
module whose top level writes a second sentinel.

### 8.4 Opt-in online targets

- `make deno-online-dax` (DENOC-014, 021): `test/e2e_deno_online/test_dax.py` runs, in the real Bun compat
  kernel with the real loader, cells using `$` templates, `$.raw`, `$.log`, `$.logStep`, `$.logWarn` through
  `jsr:@david/dax@0.42.0`, `https://deno.land/x/dax@0.38.0/mod.ts`, `…@0.39.2/mod.ts` and an import-map alias;
  each also run on the oracle Deno kernel and compared.
- `make deno-net-test`: real fetch of `https://deno.land/std@0.207.0/toml/mod.ts` and `jsr:@std/yaml@1.0.5`
  against expected lockfile hashes (P12).
- `make deno-libs-smoke`: imports of third-party libraries in the compat kernel, with pure calls only.

### 8.5 Makefile

```make
SPECS := docs/specs/bun-kernel-robustness-requirements.md docs/specs/deno-compat-requirements.md
CORPUS ?=
BUN_SAFE := bun --no-install --no-env-file --no-macros
DENO_ORACLE = $(shell node scripts/deno-oracle.mjs --path)
export DENO_NO_UPDATE_CHECK := 1

deno-oracle: ## Show the Deno used as the differential oracle (from the deno kernelspec)
	@node scripts/deno-oracle.mjs
deno-corpus-scan: ## DENOC-016: make deno-corpus-scan CORPUS=path/to/notebooks
	@test -n "$(CORPUS)" || { echo "CORPUS is required"; exit 2; }
	$(call quiet,deno-corpus-scan,$(BUN_SAFE) scripts/deno-corpus-scan.mjs $(CORPUS))
deno-corpus-check: ## DENOC-017: resolve+transpile every corpus notebook import, without evaluating
	@test -n "$(CORPUS)" || { echo "CORPUS is required"; exit 2; }
	$(call quiet,deno-corpus-check,$(BUN_SAFE) scripts/deno-corpus-check.mjs $(CORPUS))
deno-prefetch: ## DENOC-021: fill the cache for a corpus, then prove it loads offline
	@test -n "$(CORPUS)" || { echo "CORPUS is required"; exit 2; }
	$(call quiet,deno-prefetch,$(BUN_SAFE) scripts/deno-corpus-check.mjs --prefetch $(CORPUS))
deno-diff: ## DENOC-018 narrow loop: shim vs oracle Deno, one process per member
	$(call quiet,deno-diff,DENO_ORACLE=$(DENO_ORACLE) node --test test/deno-diff.test.ts)
e2e-deno: ## Deno-compat e2e: Bun compat kernel vs the oracle deno jupyter kernel
	$(call quiet,e2e-deno,DENO_ORACLE=$(DENO_ORACLE) uv run --with pytest==8.3.4 --with jupyter_client==8.6.3 --with nbclient --with nbformat pytest -p no:cacheprovider -q test/e2e_deno)
deno-online-dax: ## Opt-in, network: DENOC-014 dax forms on the real packages in the real kernel
	$(call quiet,deno-online-dax,DENO_ORACLE=$(DENO_ORACLE) uv run --with pytest==8.3.4 --with jupyter_client==8.6.3 pytest -p no:cacheprovider -q test/e2e_deno_online)
deno-net-test: ## Opt-in, network: real deno.land and jsr.io fetches against expected lockfile hashes
	$(call quiet,deno-net-test,CDPK_NETWORK_TESTS=1 node --test test/deno-net.test.ts)
deno-libs-smoke: ## Opt-in, network or warm cache: third-party libraries in the compat runtime
	$(call quiet,deno-libs-smoke,$(BUN_SAFE) test/deno-libs-smoke.mjs)
spec-coverage: ## Every BUNK and DENOC requirement id must be named by a test
	$(call quiet,spec-coverage,for s in $(SPECS); do node scripts/spec-coverage.mjs --spec $$s || exit 1; done)
verify: check test spec-coverage e2e e2e-robust e2e-deno
```

`make verify` needs the oracle Deno (section 9.0) and no network; `e2e-deno` contains no dax test (M7).

---

## 9. Tests

### 9.0 The oracle Deno (M8)

`scripts/deno-oracle.mjs`: search Jupyter's kernel directories (D12 order) for a `deno` kernelspec. If it is
ours (`metadata.asDeno`), use `metadata.replaced.argv[0]`; otherwise its `argv[0]`. If that binary exists and
`--version` runs, it is the oracle. Otherwise use `deno` on `PATH` and print
`warning: the deno kernelspec runs <path> (<version or "missing">); using PATH deno <version>`. No kernelspec and
no `PATH` deno: exit 2 naming both. Never installs anything. `--path` prints only the binary. Tests read
`DENO_ORACLE`; the harness sets `DENO_NO_UPDATE_CHECK=1` and a temp `DENO_DIR` (L9). Today: Deno 2.1.10 (R12).

### 9.1 Differential, isolated (fast loop; DENOC-008)

`test/deno-diff/cases/<member>.ts` export `async (ctx: {dir}) => observation`. `run-deno.ts` under
`$DENO_ORACLE run -A --no-lock --no-config`; `run-bun.mjs` under `bun --no-install --no-env-file` with the shim.
Both print `{value, error: {class, name, code} | null, effects}` (paths relative to `ctx.dir`, dates as `"Date"`,
pids and random names normalized). `Command` cases include `env` without `clearEnv` (merged: child sees `HOME`
and the given `PATH`, H4), `clearEnv`, missing binary, kill, stdin piping. Test names:
`DENOC-008 shim Deno.<member> matches the oracle`. This loop is for TDD speed; the in-kernel run (9.4) is the one
credited to DENOC-018.

### 9.2 Resolution and loading

- Import map vs the oracle: table of (config, specifier, referrer) through `resolveImport` and through
  `$DENO_ORACLE run` + `import.meta.resolve`, including (M9) an absolute-URL key, a relative specifier resolving to
  a mapped URL, and a remote-referrer scope (the oracle module served by the fixture server, run with a temp
  `DENO_DIR`).
- Fixture server (Node `http`, `127.0.0.1:0`): trees, relative and absolute 302s, `text/plain` `.ts`, JSON, TSX,
  extensionless and trailing-slash URLs, a jsr registry with computed checksums, request counters, a fail-all
  switch. `https:` fixtures use the injected fetch mapping `https://fx.test/…` to the same tree.
- Tripwires (Bun subprocess): P5 encoding, P6 failure caching, R1 elision, R3 CJS wrap, R4 `exports`, R5 error
  surfacing, P8 sourcemap path, `macros: false` refusal. Each fails with a message naming the Bun behaviour.

### 9.3 Kernel-level (node:test)

`test/target-exit.test.ts` (`Deno.exit(3)` on bun compat); `test/kernelspec.test.ts` (`--as-deno`, refusal with
the path, `--force` records `replaced`, shadowing path refusal); `test/bun-target.test.ts` (compat launch argv has
`--no-env-file --no-macros --cdpk-config`, env passed is `process.env` unchanged; non-compat argv unchanged).

### 9.4 e2e (`test/e2e_deno/`, pytest + jupyter_client)

Two kernels per module: the Bun compat kernel (`--as-deno` spec in a temp `JUPYTER_PATH`) and the oracle
(`$DENO_ORACLE jupyter --kernel --conn`), both started in the same temp notebook dir with the same env.

- `test_members.py` (DENOC-018, M11): for every `IMPLEMENTED_MEMBERS` entry, run its case as a cell
  (`const c = await import("<case>.ts"); JSON.stringify(await c.default({dir}))`) on both kernels and compare the
  results; also `Deno.env.toObject()` key set equality between the kernels (M5) and colour output unchanged.
  Kernel-ending members (`exit`) are compared on "statements after it did not run, state gone, next cell runs".
  Names `test_DENOC_018_<member>`; a test asserts every implemented member has one.
- `test_jupyter_parity.py` (DENOC-010, 013): display raw/update with `display_id`, broadcast, `md`, `html`,
  `confirm` answered `y`/`n`/empty, `prompt` with and without default, `allow_stdin=False`; iopub msg types and
  content compared.
- `test_children.py` (DENOC-011): `Deno.Command` child gets SIGINT on interrupt; killed on runtime death.
- `test_env.py` (DENOC-020): a `.env` beside the notebook is not loaded; `FORCE_COLOR`/`NO_COLOR`/`CDPK_*` as in
  the host env, in `Deno.env` and in a child's env; a non-compat Bun kernel still loads `.env`, has no `Deno`,
  imports `jsr:` through npm.jsr.io (fake installer), fails `https:` imports as today.
- `test_offline.py` (DENOC-006, 021): fixture server fails all requests: uncached import fails naming the URL,
  kernel then runs `1+1`; after the server recovers, re-running the cell succeeds; after `deno-corpus-check
  --prefetch` on the fixture corpus, the notebooks run with the server down.
- `test_as_deno.py` (DENOC-001, 009, 015): nbclient runs a notebook whose metadata names `deno`; alias import;
  `Deno.serve()` error text names the member.

---

## 10. spec-coverage

`SPEC_ID = /^- ([A-Z]+-\d{3}):/gm`; the prefix is the one all ids in a spec share (error if mixed); `ANY_ID` is
built from it; default globs add `test/e2e_deno/**/*.py` and `test/e2e_deno_online/**/*.py`. The Makefile loops
over `SPECS`. `test/spec-coverage.test.ts` gets a DENOC fixture spec.

---

## 11. Id → files → tests

Every test name contains its id; each listed test fails if the requirement is broken (discriminating).

| Id | Source | Discriminating tests |
|---|---|---|
| DENOC-001 | `deno-import-map.mjs`, `deno-loader.mjs`, `bootstrap.mjs`, `kernel.ts` | `deno-import-map.test.ts`: `DENOC-001 matches the oracle: <case>` (prefix alias, jsr/npm key expansion, exact key, URL-like key, scope exact/prefix, remote-URL scope, longest prefix, unmapped bare falls through); `deno-loader.test.ts`: `DENOC-001 helper static import through an alias`; `test_as_deno.py::test_DENOC_001_cell_alias_import` |
| DENOC-002 | `deno-remote.mjs`, `deno-loader.mjs` | `deno-remote.test.ts`: `DENOC-002 media type from content-type then extension`, `DENOC-002 relative Location`; `deno-loader.test.ts`: `DENOC-002 relative imports resolve against the redirected URL`, `DENOC-002 redirect and target are one instance`, `DENOC-002 remote import.meta.url is its URL`, `DENOC-002 remote importing file: fails as Deno`, `DENOC-002 remote absolute path resolves against its URL`, `DENOC-002 https importing http fails`, `DENOC-002 tripwire: encoded specifier reaches the plugin` |
| DENOC-003 | `deno-lock.mjs`, `deno-remote.mjs`, `deno-jsr.mjs` | `deno-lock.test.ts`: `DENOC-003 v2/v3/v4/v5 normalize`, `DENOC-003 conflict markers fail every remote import naming the lockfile`, `DENOC-003 lock re-read after it changes`; `deno-remote.test.ts`: `DENOC-003 body must match lock hash`, `DENOC-003 tampered cache refetched once`, `DENOC-003 lock redirects pin unversioned URLs`, `DENOC-003 lockfile never written`; `deno-loader.test.ts`: `DENOC-003 jsr meta integrity and manifest checksums` |
| DENOC-004 | `deno-jsr.mjs`, `deno-loader.mjs` | `deno-jsr.test.ts`: `DENOC-004 parse and validate specifiers`, `DENOC-004 exports subpath`; bun subprocess: `DENOC-004 lock pin wins`, `DENOC-004 unranged specifier uses the @* pin`, `DENOC-004 highest non-yanked match, prerelease rules`; `deno-loader.test.ts`: `DENOC-004 jsr file importing jsr:/ and jsr: forms` |
| DENOC-005 | `deno-loader.mjs`, `node-hooks.mjs` | `deno-loader.test.ts`: `DENOC-005 helper npm: installs the lock pin exactly` (fake installer sees `name@16.0.0` for `npm:name` pinned `@*`), `DENOC-005 install passes --ignore-scripts`, `DENOC-005 no other install`; `npm-lock.test.ts`: `DENOC-005 ignoreScripts only when asked` |
| DENOC-006 | `deno-remote.mjs`, `deno-loader.mjs` | `deno-remote.test.ts`: `DENOC-006 cached module loads with zero requests`; `deno-loader.test.ts`: `DENOC-006 child fetch fails then succeeds on retry`, `DENOC-006 abort mid-graph then retry`, `DENOC-006 cycle across a failure`, `DENOC-006 edit between prepare and load serves the snapshot`, `DENOC-006 node_modules under the config dir is not intercepted`; `test_offline.py::test_DENOC_006_*` |
| DENOC-007 | `deno-loader.mjs` | `deno-loader.test.ts`: `DENOC-007 local JSON with type json`, `DENOC-007 remote JSON default export only` |
| DENOC-008 | `deno-compat.mjs`, `deno-command.mjs` | `deno-diff.test.ts`: `DENOC-008 shim Deno.<member> matches the oracle`; `deno-compat.test.ts`: `DENOC-008 FsFile extendable at module init` |
| DENOC-009 | `deno-compat.mjs`, `deno-members.mjs` | `deno-compat.test.ts`: `DENOC-009 stub throws NotSupported naming the member`, `DENOC-009 aliased call names the member`, `DENOC-009 stub class extendable, construct throws`, `DENOC-009 every oracle member is implemented or stubbed`; `test_as_deno.py::test_DENOC_009_cell_error_names_member` |
| DENOC-010 | `bootstrap.mjs`, `deno-compat.mjs` | `test_jupyter_parity.py::test_DENOC_010_*`; `display.test.ts`: `DENOC-010 broadcast returns a promise` |
| DENOC-011 | `deno-command.mjs` | `test_children.py::test_DENOC_011_interrupt_reaches_child`, `::test_DENOC_011_runtime_death_kills_child`; `deno-command.test.ts`: `DENOC-011 not detached: same process group` |
| DENOC-012 | `deno-compat.mjs` | `target-exit.test.ts`: `DENOC-012 Deno.exit on bun compat ends the runtime like process.exit` |
| DENOC-013 | `bootstrap.mjs` | `test_jupyter_parity.py::test_DENOC_013_confirm_*`, `::test_DENOC_013_prompt_*` |
| DENOC-014 | (none: D9) | opt-in `test_dax.py::test_DENOC_014_<form>_<import style>` (kernel vs oracle) |
| DENOC-015 | `main.ts`, `kernel.ts` | `kernelspec.test.ts`: `DENOC-015 --as-deno writes kernelspec deno`, `DENOC-015 refuses an existing deno spec naming its path`, `DENOC-015 --force replaces and records it`, `DENOC-015 refuses when shadowed`; `test_as_deno.py::test_DENOC_015_metadata_deno_opens_on_bun` |
| DENOC-016 | `deno-corpus-scan.mjs` | `deno-corpus-scan.test.ts`: `DENOC-016 all-supported fixture exits 0`, `DENOC-016 unsupported member, scheme, global each listed, exit 1`, `DENOC-016 indirect Deno access reported`, `DENOC-016 type-only Deno references not counted` |
| DENOC-017 | `deno-corpus-check.mjs`, `transform.ts` | `deno-corpus-check.test.ts`: `DENOC-017 every fixture notebook resolves and transpiles`, `DENOC-017 broken import reported with notebook, cell, specifier`, `DENOC-017 type-only import of a missing module is not an error` |
| DENOC-018 | `test/deno-diff/**`, `test/e2e_deno/test_members.py` | `test_members.py::test_DENOC_018_<member>` (in kernel vs oracle kernel), `::test_DENOC_018_every_member_has_a_case` |
| DENOC-019 | `deno-corpus-*.mjs`, `deno-loader.mjs`, `bun-target.ts` | `deno-corpus-check.test.ts`: `DENOC-019 checker: sentinels absent` (top-level and macro sentinel), `DENOC-019 quoted-key macro refused`; `deno-corpus-scan.test.ts`: `DENOC-019 scanner: sentinels absent`; `deno-corpus-check.test.ts`: `DENOC-019 scripts contain no import() of corpus modules`; `bun-target.test.ts`: `DENOC-019 compat runtime has --no-macros` |
| DENOC-020 | `bun-target.ts`, `bootstrap.mjs`, `deno-command.mjs`, `node-hooks.mjs` | `bun-target.test.ts`: `DENOC-020 compat launch: unchanged env, --no-env-file, --cdpk-config`, `DENOC-020 non-compat launch unchanged`; `test_env.py::test_DENOC_020_*` (no `.env`, env equal to host in `Deno.env` and children, non-compat unchanged); `deno-diff`: Command `env` merge case |
| DENOC-021 | `deno-corpus-check.mjs` | `deno-corpus-check.test.ts`: `DENOC-021 prefetch fills the cache and proves offline load`, `DENOC-021 prefetch reports an offline failure`; `test_offline.py::test_DENOC_021_prefetched_corpus_runs_offline`; opt-in `test_dax.py` (named DENOC-021 too) |

---

## 12. Phased plan (one `worker` per phase; TDD: failing tests first)

Dependencies: P0 → {P1, P4}; P1 → P2 → P3; {P3, P4} → P5 → P6 → P7.

| Phase | Scope | Acceptance |
|---|---|---|
| P0 | spec-coverage generalization, `SPECS` loop; `scripts/deno-oracle.mjs` + `make deno-oracle`; fixture server + fake https fetch with unit tests | `make test-one FILE=test/spec-coverage.test.ts` PASS; `node scripts/spec-coverage.mjs --spec docs/specs/deno-compat-requirements.md` lists 21 `MISSING`, exit 1; BUNK coverage exit 0; `make deno-oracle` prints the 2.1.10 path |
| P1 | `deno-import-map.mjs`, `deno-lock.mjs`, `deno-jsr.mjs` (pure) + oracle table (M9 rows) + v2-v5 fixtures + key normalization | `make test-one FILE=test/deno-import-map.test.ts`, `…deno-lock…`, `…deno-jsr…` PASS |
| P2 | `deno-remote.mjs`: fetch, redirects, media types incl. tsx/jsx, cache, lock checks, lock re-read, never written | `make test-one FILE=test/deno-remote.test.ts` PASS |
| P3 | `deno-loader.mjs`: sessions (mutex, worklist, commit/rollback), single `Bun.build` pass (macros off, ESM suffix, `exports` suffix with retry, define, sourcemap fix), remote/local rules, plugin with escaped filter, npm pins + `--ignore-scripts`; tripwires first (port the R-probes) | `make test-one FILE=test/deno-loader.test.ts` PASS |
| P4 | shim: section 6 members, stubs from generated `deno-members.mjs` (oracle), `deno-command.mjs` (env merge), differential cases | `make deno-diff` PASS; `make test-one FILE=test/deno-compat.test.ts` PASS |
| P5 | wiring: `main.ts` (`--as-deno`, `--force`, search), `kernel.ts`, `bun-target.ts` (compat argv/env), `bootstrap.mjs` (`--cdpk-config`, shim, loader), `package.ts`; `test/e2e_deno/*` | `make test` PASS; `make e2e-deno` PASS; `make e2e-robust` PASS; `make e2e RUNTIME=bun` PASS (DENOC-020 regression) |
| P6 | scan and check scripts, `--prefetch`, fixture corpus with sentinels, Makefile targets, opt-in tests | `make test-one FILE=test/deno-corpus-scan.test.ts` and `…check…` PASS; operator runs `make deno-corpus-scan`, `deno-corpus-check`, `deno-prefetch CORPUS=path/to/notebooks`, `deno-online-dax` and records results |
| P7 | docs (IMPLEMENTATION.md, integration-bun.md, known-gaps.md: bundler differences, mutable URLs, non-literal dynamic import, stdin) | `make verify` PASS; DENOC spec-coverage `21/21 ids covered` |

P3 is the riskiest (Bun behaviours) and starts by turning P5, P6, R1-R6 into tripwire tests. P1, P2, P4 are the
largest.

---

## 13. Rejected or unchanged from rev 1

Unchanged: D4 jsr.io files (over npm.jsr.io), own cache (no `DENO_DIR`), dax source on the shim (no `dax-sh`),
`stdin: "inherit"` → empty. Dropped: the `MACRO_ATTRIBUTE` regex (H5), `scanImports` as scanner (M1), the dax
fixture cache (M7), `explainMissing` for Bun (M12), env-based kernel config in compat mode (M5).

---

## 14. Constants

| Name | Value | Where |
|---|---|---|
| `REMOTE_SPECIFIER_PREFIX`, `REMOTE_SPECIFIER_SUFFIX` | `"@cdpk-remote/"`, `".js"` | deno-loader |
| `REMOTE_NAMESPACE`, `SOURCE_NAMESPACE` | `"deno-remote"`, `"deno-src"` | deno-loader |
| `ESM_SUFFIX`, `CJS_GLOBALS_SUFFIX` | `"\nexport {};\n"`, `"var exports, module;\n"` | deno-loader |
| `UMD_PROBE` | `/\btypeof\s+(exports|module)\b/` | deno-loader |
| `REMOTE_TO_LOCAL_ERROR`, `HTTPS_TO_HTTP_ERROR` | Deno's texts (D1) | deno-loader |
| `DENO_CACHE_SUBDIR`, `DENO_CACHE_LAYOUT`, `DENO_CACHE_DIR_ENV` | `"deno"`, `"v1"`, `"CDPK_DENO_CACHE_DIR"` | deno-remote |
| `JSR_URL_ENV`, `JSR_DEFAULT_URL`, `JSR_NAME_PATTERN` | `"JSR_URL"`, `"https://jsr.io/"`, `/^[a-z0-9][a-z0-9-]{0,63}$/` | deno-jsr |
| `JSR_CHECKSUM_PREFIX`, `UNRANGED` | `"sha256-"`, `"*"` | deno-jsr, deno-lock |
| `MAX_REDIRECTS` | `10` | deno-remote |
| `LOCKFILE_NAME`, `SUPPORTED_LOCK_VERSIONS` | `"deno.lock"`, `["2","3","4","5"]` | deno-lock |
| `BUN_COMPAT_FLAGS` | `["--no-env-file", "--no-macros"]` | bun-target |
| `CDPK_CONFIG_ARG` | `"--cdpk-config"` | bun-target, bootstrap |
| `AS_DENO_KERNEL_NAME`, `AS_DENO_DISPLAY_NAME` | `"deno"`, `"Deno (cdp-kernel, Bun)"` | main |
| `NOT_SUPPORTED_SUFFIX` | `"is not supported on the Bun kernel"` | deno-compat |
| `STDIN_INHERIT_AS` | `"ignore"` | deno-command |
| `UNSUPPORTED_COMMAND_OPTIONS` | `["uid", "gid", "windowsRawArguments"]` | deno-command |
| `TEMP_NAME_HEX_BYTES` | `8` | deno-compat |
| `SUPPORTED_SCHEMES`, `SUPPORTED_GLOBALS`, `SUPPORTED_IMPORT_META` | section 8.1 | deno-corpus-scan |

---

## 15. Risks

| Risk | Mitigation |
|---|---|
| Bun changes P5, P6, R1, R3, R4 | Tripwires; `BUN_VERSION` pinned; upgrade through `make verify` |
| Bundler output differs from Deno (D1 list) | Known-gaps; online dax and libs smoke run real libraries through the real pass |
| A library's Deno branch hits a stub (D7) | The error names the member; add it with a differential case |
| Unlocked mutable URLs run today's content on first fetch | Checker lists unlocked URLs; `deno-prefetch` then pins the cache content; known-gaps |
| Shim targets the 2.1 oracle; a later Deno kernel differs (P19 EISDIR) | Oracle version in `deno-members.mjs` header; re-run `make deno-diff` and e2e after an oracle change |
| Non-literal dynamic import failure is sticky (D2 step 5) | Documented in known-gaps |
| `make verify` needs the oracle Deno | `deno-oracle` falls back to `PATH` with a warning; CI already has Deno |

---

## 16. Review resolution

| Finding | Resolution |
|---|---|
| H1 | DENOC-020/021 designed (D11, D12, 8.2, 8.4), mapped (section 11), phased; coverage counts 21 |
| H2 | D2 sessions: serialized, worklist, commit only on full success, discard on failure/abort, cycle-safe; tests in DENOC-006 row; R6 |
| H3 | D8 npm lock pins (`@*` normalization, peer suffix stripped) |
| H4 | D11 env merge, explicit env always; differential `env` case |
| H5 | `macros: false`, `Transpiler({macro: false})`, `--no-macros` everywhere; regex dropped; quoted-key test |
| M1 | Single `Bun.build` pass is scanner and rewriter (R1); type-only and unused imports dropped like Deno |
| M2 | Snapshots served from memory (R6 step 3); unprepared project file → prepare in `onLoad` |
| M3 | Escaped filter excluding `node_modules`; no internal-error path for project files |
| M4 | `--no-env-file` in compat mode; `test_env.py` |
| M5 | Runtime started with the host env unchanged; config via `--cdpk-config` (R8 shows runtime restore can't work) |
| M6 | `@*` key normalization for jsr and npm; test |
| M7 | No vendored dax; dax only in `deno-online-dax` |
| M8 | Oracle = the `deno` kernelspec's binary (2.1.10), fallback `PATH` with warning; shim targets it (EISDIR) |
| M9 | URL-like keys, remote-referrer scopes, order map → lock redirects → HTTP; oracle rows |
| M10 | `export {}` suffix; `var exports, module;` for UMD; remaining differences listed; tripwires |
| M11 | `test_members.py` runs every member in the real kernel vs the oracle kernel |
| M12 | Throwing stubs for every non-implemented oracle member; the thrown error names it |
| M13 | `--ignore-scripts` for compat installs, checker and prefetch |
| L1 | Remote → `file:` and https → http rejected with Deno's texts; tests |
| L2 | jsr scope/name pattern |
| L3 | Lock re-read on mtime/size change per session |
| L4 | Search all kernel dirs; refuse naming the path; refuse when shadowed; own spec needs `--force` too |
| L5 | Indirect `Deno` access and `DENO_ONLY_GLOBALS` reported |
| L6 | Remote `import.meta.filename/dirname` → `undefined` via `define` |
| L7 | Deno behaviour (lock hash else first cached fetch); checker lists unlocked URLs; known-gaps |
| L8 | `tsx`/`jsx` media types and loaders |
| L9 | `DENO_NO_UPDATE_CHECK=1`, temp `DENO_DIR` for oracle runs |

---

## 17. Revision 3: second review (N1-N16), DENOC-022, BUNK-037

Every finding of the second review stands. Decisions, by finding; each names the section it overrides.

### 17.1 Loader (D1, D2, D8; DENOC-005, 007)

- **N2** `NODE_ENV`: every D1 build passes `define: {"process.env.NODE_ENV": "process.env.NODE_ENV"}` (left
  live, as in Deno). `typeof require` folding and the injected `__dirname`/`__filename` stay; they are spec Known
  limits. `deno-corpus-check` prints one informational line per prepared module containing `typeof require`,
  `__dirname`, `__filename`, `typeof global` (exposure report, not a failure). Tripwire: the define keeps the
  expression (`DENOC-020 tripwire: NODE_ENV not inlined`).
- **N3** literal dynamic `import()`: in the D1 `onResolve`, `args.kind === "dynamic-import"` targets are
  *optional*. The session tries to prepare them with the same worklist; a failure (fetch, integrity, resolution,
  build) is logged with the URL, the optional subgraph's snapshots are dropped, and the session still commits.
  The emitted target is the same (`@cdpk-remote/…` or a path), so the `import()` reaches `onLoad` with no
  snapshot, which runs a prepare session there (D2 step 5, now also for `deno-remote`); its failure rejects that
  `import()` naming the URL. Tests: `DENOC-007 failed literal dynamic import does not fail the static import`,
  `DENOC-007 that import() rejects naming the URL when it runs`, `DENOC-007 reachable literal dynamic import is
  prefetched`. The P6 stickiness of that one failed `import()` is a known gap.
- **N7** transitive npm pins (DENOC-005): with a lockfile that has an `npm` section, compat `npm:` installs go to
  a per-lock project dir `<bun npm cache>/deno-lock/<sha256 of the normalized npm graph>/`, whose generated
  `package.json` has `dependencies` = every top-level `npm:` pin in the lock (`"<name>": "<version>"`) and
  `overrides` = `{name: version}` for every package the lock's `npm` section holds at exactly one version.
  Installed once with `bun install --ignore-scripts` (then reused; a `.complete` marker written last). Names the
  lock holds at several versions cannot be expressed by Bun's top-level-only `overrides`; the worker probes nested
  overrides on Bun 1.4.5 first and uses them if honoured, otherwise those names would be a Known limit. Result: used (see below). **Probe result (P3, Bun 1.4.5, offline, `file:` deps):** nested `overrides` (`{"c": {"shared": ...}}`), npm-style `c>shared` and `resolutions` `c/shared` are honoured, and the combined form `{".": "<ver>", "X": "<v>"}` pins the package and its child together (a nested-only object leaves the package's own range alone; a bare string pins only the package). Not verified against registry semver ranges (no network). `npmProjectFromLock` therefore emits, for each dependent P of a multi-version name X, `overrides[P] = {".": <P's version if single-version>, X: v}`; the one case Bun cannot express (several versions of P needing different versions of X, overrides being keyed by name) is returned as `unexpressible`, logged at install, and stays a Known limit. After the
  install every top-level package's installed `version` is compared with the lock and a mismatch fails the import
  naming both. No lock, or a specifier the lock does not pin: D8 as before (shared cache, `bun add --exact
  --ignore-scripts`). Pure function `npmProjectFromLock(lock) → {packageJson, multiVersion: string[]}` is
  unit-tested; the installer is injected (N16).
- **N12** symlinks (DENOC-007): the project `onLoad` filter is built from `realpath(configDir)` (macOS temp dirs
  are symlinks), excluding `/node_modules/`. A project file whose `realpath` differs from its path is emitted as
  `@cdpk-local/<encodeURIComponent(path)>.js`, resolved by `onResolve({filter: /^@cdpk-local\//})` into namespace
  `deno-local` and served from its snapshot with `define` for `import.meta.url/filename/dirname` = the link path,
  so its imports are rewritten and its identity is the link path (two instances with its target, as in Deno).
  Constants `LOCAL_SPECIFIER_PREFIX = "@cdpk-local/"`, `LOCAL_NAMESPACE = "deno-local"`. Test:
  `DENOC-007 symlinked helper goes through the loader` (alias import inside a file reached through a symlinked dir).
- **N13** documented in known-gaps and spec Known limits (assign to `const` fails at load).

### 17.2 Shim (section 6; DENOC-008, 009, 018, 020)

- **N6** Node `--deno-compat` is unchanged: `createDenoShim` keeps its current defaults, and
  `test/deno-compat.test.ts` keeps every existing assertion. Bun compat passes `createDenoShim({jupyter, target:
  "bun-compat"})`, which selects stubs (D7), the Deno 2.1.10 behaviours (plain-`Error` `EISDIR`, temp-file
  layout, `args: []`) and `Command` from `deno-command.mjs`. New Bun-compat assertions live in
  `test/deno-shim-bun.test.ts` (Bun subprocess) and the differential cases. Option values are a named constant
  set (`SHIM_TARGET = {node: "node", bunCompat: "bun-compat"}`).
- **N11** `Deno.args` is `[]`; bootstrap removes `CDPK_CONFIG_ARG` and its value from `process.argv` right after
  reading them (`process.argv` = `[execPath, bootstrapPath]`). Test: `DENOC-020 process.argv and Deno.args carry no
  kernel arguments`.
- **N15** `clearEnv: true` with no `PATH` in `env`: a command name without `/` is not looked up on the parent's
  `PATH`; it fails as Deno 2.1.10 does (class and message pinned by the differential case
  `DENOC-008 Command clearEnv without PATH`).

### 17.3 Oracle (section 9.0; DENOC-018)

- **N6** `scripts/deno-oracle.mjs` exports `DENO_ORACLE_VERSION = "2.1.10"`. Resolution order: `DENO_ORACLE`
  env (CI), the `deno` kernelspec's binary (the saved replaced spec when ours, 17.5), `deno` on `PATH`. The chosen
  binary's `--version` must start `deno 2.1.10 `; otherwise every oracle test **fails** (never skips) with
  `oracle Deno is <path> <version>; tests need Deno 2.1.10 (DENO_ORACLE_VERSION). Install it and set DENO_ORACLE`.
  `node`/shim binaries are rejected by the same check (N9).
- CI: each job that runs oracle tests first installs Deno 2.1.10 with the pinned `denoland/setup-deno` action,
  copies the binary to `$RUNNER_TEMP/deno-oracle/deno`, exports `DENO_ORACLE` to it, and then runs the existing
  `setup-deno` step for `matrix.deno` unchanged (the kernel-under-Deno jobs keep `v2.x`).

### 17.4 dax (D9; DENOC-014, 016, 021)

- **N1** one case file `test/e2e_deno_online/dax-cases.json` maps covered dax members (top-level
  `$.<member>`, the `` $`…` `` template, and methods chained on a template, `$.path(…)`, or `$.progress(…)`)
  to cell code that exercises them harmlessly (temp dirs, `echo`, `true`,
  local `which` targets). `test_dax.py` runs every case on every import style (`jsr:@david/dax@0.42.0`,
  `https://deno.land/x/dax@0.38.0/mod.ts`, `…@0.39.2/mod.ts`, an import-map alias) in the real Bun compat kernel
  and in the oracle `deno jupyter` kernel and compares outputs; test names
  `test_DENOC_014_<member>_<style>`. `deno-corpus-scan` extracts the same member kinds (from transpiled JS:
  `\$\.(\w+)`, template tags, and `.method(` chained directly on a `` $`…` `` / `$.path(…)` / `$.progress(…)` call,
  using a balanced scan) and fails, listing each, on a member absent from `dax-cases.json`.

### 17.5 Kernel selection and launch (D11, D12, section 7; DENOC-015, 020, 022)

- **N5** compat flags: `BUN_COMPAT_FLAGS = ["--no-env-file", "--no-macros", "--config=<runtime/bunfig-empty.toml>"]`
  (an empty file shipped in `RUNTIME_FILES`), so no project `bunfig.toml` applies. Test in `test_env.py` with a
  `bunfig.toml` whose `preload` would write a sentinel.
- **N8 / DENOC-022**: `src/bun-version.ts` exports `TESTED_BUN_VERSION = "1.4.5"`; a unit test asserts the
  Makefile's `BUN_VERSION ?=` equals it. In compat mode, `BunTarget` runs `<exe> --version` once before the first
  launch; if it differs and `--allow-untested-bun` was not given, the kernel refuses to start the runtime with
  `DENOC-022: Bun <found> is not the tested Bun <TESTED_BUN_VERSION>; install it or pass --allow-untested-bun`
  (no runtime spawned, kernel exits non-zero). `--allow-untested-bun` is a `kernel` flag and an `install` flag
  that `--as-deno` writes into the kernelspec argv. Tested with `test/fixtures/fake-bun.mjs` reporting another
  version.
- **N9** saved spec: before `--as-deno --force` overwrites or shadows a `deno` kernelspec that is not ours, its
  whole directory is copied to `<user data dir>/cdp-kernel/replaced-kernelspecs/deno/` (outside `kernels/`, so
  Jupyter does not list it) together with `origin.json` `{path}`. If a saved copy already exists it is never
  overwritten; if the existing spec is ours (`metadata.asDeno`) nothing is saved. `uninstall --as-deno` removes our
  spec and, when a saved copy exists and its origin path no longer holds a spec, restores it there, then deletes
  the saved copy; it prints what it restored. The oracle reads the saved copy's `argv[0]` when the current spec is
  ours.
- **N4** at `--as-deno` install, when the replaced spec's `argv[0]` is a version-manager launcher
  (path matches `VERSION_MANAGER_SHIM_PATTERNS`: `/shims/`, `/.volta/bin/`, `/.asdf/`, `/mise/`, or the file
  starts with `#!`), print `warning: the replaced deno kernelspec started Deno through <path>; …` naming the
  Known limit. Not an error.
- **N16** test-only hooks: `kernel --deno-test-hooks <path>` is honoured only when `realpath(path)` lies inside
  the package's own `test/` directory (not shipped in the npm/JSR package, so a production install cannot load
  one); otherwise the kernel exits with a usage error. The host passes the path in `--cdpk-config`
  (`testHooks`), and bootstrap `import()`s it before installing the loader. The module exports optional
  `fetch(request)` (maps `https://fx.test/…` to the fixture server) and `npmInstall(dir, args)` (fake installer).
  No environment variable and no cell-reachable API sets either. Documented in docs/development.md.

### 17.6 Interrupt (BUNK-037, N10)

`BunTarget` keeps `#descendantSnapshot: Promise<Set<number>> | null`. It starts one (`descendantPids`, existing
bound `DESCENDANT_LOOKUP_TIMEOUT_MS`) when the runtime is ready and again when each cell finishes, and
awaits the current one before dispatching the next cell, so the cell's own children can never be in it. On an
interrupt, the cell's targets are `descendants now − snapshot`. If the snapshot failed, it logs that and falls
back to every descendant (the old behaviour). Cost: one `ps` per cell, overlapped with idle time between cells.
Tests: `BUNK-037: an earlier cell's long-lived child survives an interrupt of a later cell` and
`BUNK-037: a child started by the interrupted cell gets SIGINT` (e2e_robust/test_interrupt.py), plus a unit test
of the set difference.

### 17.7 Verification (sections 8, 10, 11)

- **N14** `import.meta.resolve` is removed from `SUPPORTED_IMPORT_META`; the scan reports each use.
- Sentinel no-evaluation tests (DENOC-019) cover the scanner, the checker **and `--prefetch`**; the
  no-`import(` grep covers both scripts **and `runtime/deno-loader.mjs`** plus every repo module they import
  transitively (any `import(` whose argument is not a string literal naming a repo file fails).
- A notebook file that is not valid JSON is reported by the scan as `skipped: not valid JSON` (informational):
  Jupyter cannot open it, so the kernel cannot run it. Every other finding exits 1.
- Scan findings are two classes. Kernel-support findings fail the scan (exit 1): unsupported or stubbed `Deno`
  member, scheme, global, `import.meta` member, untested dax member, indirect `Deno`/`$` access, `macro-import`,
  `unresolved-specifier`, `config-error`. Corpus defects that fail on the oracle Deno 2.1.10 too (`import-assertion`
  (`assert {type}`, still scanned as `with`), `unparseable`, `missing-module`) are printed under `corpus defects
  (fail on Deno 2.1.10 too; not counted):` and do not fail it, like non-JSON notebooks.
- Dedupe for `deno-corpus-check`: by (config path, code-cell contents); the report gives notebooks found, distinct,
  OK, failed.
- spec-coverage covers both specs; `make spec-coverage` prints one `N/N ids covered` line per spec and a test
  fixture spec with a DENOC prefix.
- Id map additions: DENOC-022 → `bun-target.test.ts`: `DENOC-022 compat refuses an untested Bun naming both
  versions`, `DENOC-022 --allow-untested-bun starts it`, `bun-version.test.ts`: `DENOC-022 tested Bun equals the
  Makefile BUN_VERSION`; DENOC-015 adds `--force keeps the first saved copy`, `uninstall --as-deno restores it`,
  `shim launcher warns`.

### 17.8 Phases (replaces section 12's table where they differ)

| Phase | Scope | Acceptance |
|---|---|---|
| P0 | spec-coverage multi-spec; `deno-oracle.mjs` with `DENO_ORACLE_VERSION` + CI; fixture server + fake fetch; `bun-version.ts` | `make spec-coverage` prints BUNK 43/43 and DENOC 0/22 (exit 1 until P7); `make test-one FILE=test/spec-coverage.test.ts`, `…deno-oracle…`, `…bun-version…` PASS |
| P0b | BUNK-037 snapshot (17.6) | `make test-one FILE=test/bun-target-hardening.test.ts`; `make e2e-robust ROBUST=test/e2e_robust/test_interrupt.py` PASS |
| P1-P3 | as section 12 plus 17.1 | as section 12 |
| P4 | shim, Bun-compat target (17.2), Node shim unchanged | `make deno-diff`; `make test-one FILE=test/deno-compat.test.ts` (unchanged) PASS |
| P5 | wiring plus 17.5 | as section 12, plus `make e2e RUNTIME=node`, `make e2e RUNTIME=workerd` |
| P6 | scan/check/prefetch plus 17.4, 17.7 | as section 12, plus `make deno-online-dax` |
| P7 | docs, CHANGELOG | `make verify` PASS with BUNK 43/43, DENOC 22/22 |

---

## 18. Revision 4: fresh re-review (R1-R12)

Decisions by the coordinator; mechanisms below. Every fix lands with a test naming its id that failed first.

- **R1 (DENOC-016, 017)** The checker resolves every bare, `node:` and `bun:` specifier that any prepared module
  externalizes (each snapshot's `deps`, with that module's directory as referrer), not only the cell's: bare via
  `Bun.resolveSync(spec, dir)` (resolution only), `node:`/`bun:` against Bun's own builtin list
  (`builtinModules` from `node:module` under Bun, plus the `bun:` modules Bun resolves). The scan validates
  `node:` names against the same list (`unsupported-builtin`). Failure: `FAIL <nb> cell <n>: <module>: <spec>`.
- **R2 (DENOC-003)** In compat mode a project config that exists but is rejected (parse error, untrusted
  directory) does not drop the lockfile: the host sends `configError {path, reason}` in `--cdpk-config`; the
  loader's lock reader then throws `cannot use project config <path>: <reason>` for every remote, `jsr:` and
  `npm:` import (local imports still load, as for a bad lockfile). The checker reports the same error as FAIL.
- **R3 (BUNK-037)** Without a pre-cell snapshot, an interrupt signals no descendant and writes why on stderr;
  the cell itself is still interrupted (abort, BUNK-038/039). Same as a listing that fails at interrupt time.
- **R4 (DENOC-015)** Any install whose kernelspec name is `deno` (`--as-deno`, or `--name deno` with any
  runtime) goes through the same refuse / `--force` / save / restore path.
- **R5 (DENOC-022)** No probe cache: `<exe> --version` runs before every runtime start (launch, restore,
  respawn), and the `versions.bun` the runtime reports in `ready` is checked too; a mismatch kills that runtime
  and refuses, unless `--allow-untested-bun`.
- **R6 (DENOC-016, 017)** Discovery follows symlinked `.ipynb` files whose realpath is inside the corpus root,
  deduplicated by realpath, and lists each (`INFO symlinked notebook <link> -> <target>`); a target outside the
  root is listed as skipped. Symlinked directories stay listed-and-skipped.
- **R7 (DENOC-015)** `uninstall --as-deno` validates the saved copy (`kernel.json` and `origin.json` parse,
  origin writable) and restores it (copy to a sibling temp dir, then rename into place) before removing ours;
  on any failure ours stays and the command exits non-zero naming the cause.
- **R8 (DENOC-006)** Every loader fetch carries `AbortSignal.any([cell signal, AbortSignal.timeout(
  LOADER_FETCH_TIMEOUT_MS)])` (constant, default 60 s; the store takes `fetchTimeoutMs` for tests). A timeout
  fails that import with `cannot load <url>: no response within <n> s`; the session is discarded and the mutex
  released (`finally`). A `prepare` queued on the mutex whose own signal aborts rejects without waiting.
- **R9 (DENOC-005)** After a per-lock install every installed package (every `package.json` under
  `node_modules`, nested included) must be a `name@version` the lock's npm graph holds; otherwise the import fails
  listing each `name@installed (lock: v1, v2)`. This replaces the informational line for unexpressible pairs.
- **R10** spec-coverage matches ids with boundaries (`DENOC-01` never credits `DENOC-010`, `DENOC-0170` never
  credits `DENOC-017`); CI installs exactly the Makefile `BUN_VERSION`. Conditionally skipped tests still count
  (documented in known-gaps).
- **R11** Unparseable cells stay corpus defects; known-gaps records the evidence (Deno 2.1.10 rejects the same
  syntaxes: `import x = require()`, top-level `return`).
- **R12 (DENOC-021)** Under `--prefetch` a literal dynamic import that could not be fetched is a `FAIL` line in
  both passes and the target exits non-zero.
- Check summary labels: `deno notebooks: N found, M distinct by cell code (each checked in its own directory),
  K OK, F failed`; `not checked: X notebooks whose kernelspec is not deno, Y not valid JSON`.
