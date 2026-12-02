#!/usr/bin/env node
// cdp-kernel CLI.
//   cdp-kernel install [--runtime node|deno|bun|workerd|celld] [--deno-compat] [--type-strip esbuild|sucrase] [--no-language-service] [--no-checkpoints] [--pin] [--name NAME] [--display NAME]
//   cdp-kernel kernel --runtime node|deno|bun|workerd|celld [--deno-compat] [--type-strip esbuild|sucrase] [--no-language-service] [--no-checkpoints] --conn CONNECTION_FILE
//   cdp-kernel install --runtime bun --as-deno [--force] [--allow-untested-bun]   (DENOC-015: kernelspec `deno`)
//   cdp-kernel uninstall --as-deno
//   cdp-kernel list
//   cdp-kernel uninstall [NAME...] [--name NAME] [--all]
//   cdp-kernel version
//
// --deno-compat (Node only) adds a `Deno` namespace for notebooks written for
// `deno jupyter`; see runtime/deno-compat.mjs. --type-strip picks what
// removes cells' types (src/transform.ts). --no-language-service turns off
// typed completion (src/language-service.ts), which costs about 150 MB
// while in use. --no-checkpoints (Bun only) turns off the pre- and post-cell
// checkpoints and jupyter.rollback(); install records it in the kernelspec
// (BUNK-008). install writes a kernelspec that survives Node upgrades
// (#508): it runs a copy of an npm-installed package kept in the Jupyter data
// directory, and names the version manager's shim for node or deno (--pin
// keeps the exact binary); see src/stable-install.ts.

import process from "node:process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { parseArgs } from "node:util";
import { Kernel, parseConnectionInfo } from "./kernel.ts";
import { assertTestedBun, checkDenoTestHooks } from "./bun-target.ts";
import type { RuntimeName } from "./target.ts";
import { isTypeStripperName, type TypeStripperName } from "./transform.ts";
import { hostRuntime, kernelArgv, moduleOrigin, VERSION } from "./package.ts";
import {
  isVersionManagerLauncher,
  jupyterDataDir,
  jupyterSearchDirs,
  kernelspecPath,
  pinnedByManager,
  pruneStableCopies,
  savedKernelspecDir,
  stableExecPath,
  stableOrigin,
} from "./stable-install.ts";

/** The default kernelspec name's suffix when checkpoints are off, so it doesn't replace the checkpointing one. */
const NO_CHECKPOINTS_SUFFIX = "-nockpt";
const NO_CHECKPOINTS_DISPLAY_SUFFIX = " (no checkpoints)";
const NO_CHECKPOINTS_RUNTIME = "bun";
const NO_CHECKPOINTS_ONLY_BUN = `--no-checkpoints is only valid with --runtime ${NO_CHECKPOINTS_RUNTIME}`;

/** DENOC-015: the kernelspec `install --runtime bun --as-deno` writes, which replaces Deno's own. */
const AS_DENO_KERNEL_NAME = "deno";
const AS_DENO_DISPLAY_NAME = "Deno (cdp-kernel, Bun)";
const AS_DENO_RUNTIME = "bun";
const ORIGIN_FILE = "origin.json";
const KERNELSPEC_FILE = "kernel.json";
const ALLOW_UNTESTED_ONLY = `--allow-untested-bun is only valid with --runtime ${AS_DENO_RUNTIME} --deno-compat or --as-deno`;
const AS_DENO_USAGE = `--as-deno requires --runtime ${AS_DENO_RUNTIME} and cannot be combined with --name`;

function isRuntime(value: unknown): value is RuntimeName {
  return value === "node" || value === "deno" || value === "bun" || value === "workerd" || value === "celld";
}

function kernelsDir(): string {
  return join(jupyterDataDir(), "kernels");
}

/** `path` with links resolved, or undefined when it doesn't resolve (a shim script resolves to itself). */
function realTarget(path: string): string | undefined {
  try {
    return realpathSync(path);
  } catch {
    return undefined;
  }
}

// Jupyter's kernel names; anything else could point outside the kernels
// directory.
const KERNEL_NAME = /^[A-Za-z0-9._-]+$/;

function isKernelName(name: string): boolean {
  return KERNEL_NAME.test(name) && name !== "." && name !== "..";
}

interface AsDenoInstall {
  force: boolean;
}

interface ReplacedSpec {
  path: string;
  argv: string[];
}

function readSpecFile(dir: string): { argv?: unknown; metadata?: { asDeno?: unknown; replaced?: unknown } } | undefined {
  try {
    return JSON.parse(readFileSync(join(dir, KERNELSPEC_FILE), "utf8"));
  } catch {
    return undefined;
  }
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : [];
}

/**
 * DENOC-015, DENOC-022 (N4, N9, D12): checks every Jupyter kernel directory for a `deno` kernelspec before
 * `--as-deno` writes one. Exits 2 when one exists and `force` is not set, or when `force` could not take effect
 * because the existing one sits on a higher-priority path. With `force`, saves a replaced spec that is not ours
 * (refusing, never overwriting, when a saved copy exists) and clears the user data dir's `deno` directory. Returns what it replaced.
 */
function prepareAsDeno(target: string, force: boolean): ReplacedSpec | undefined {
  const dirs = jupyterSearchDirs();
  const userIndex = dirs.indexOf(jupyterDataDir());
  const found = dirs.map((dir, index) => ({ index, path: kernelspecPath(dir, AS_DENO_KERNEL_NAME) })).find((entry) => existsSync(entry.path));
  if (found === undefined) return undefined;
  if (!force) {
    console.error(`kernelspec "${AS_DENO_KERNEL_NAME}" already exists at ${found.path}; pass --force to replace it`);
    process.exit(2);
  }
  if (found.index < userIndex) {
    console.error(
      `kernelspec "${AS_DENO_KERNEL_NAME}" exists at ${found.path}, which Jupyter searches before ${dirname(dirname(target))}: ` +
        "the new one would be shadowed. Remove that kernelspec, or install it there",
    );
    process.exit(2);
  }
  // A directory without a readable kernel.json still counts as an existing spec (DENOC-015); it is saved like any other.
  const spec = readSpecFile(found.path);
  const ours = spec?.metadata?.asDeno === true;
  const saved = savedKernelspecDir(jupyterDataDir(), AS_DENO_KERNEL_NAME);
  if (!ours && existsSync(saved)) {
    console.error(
      `kernelspec "${AS_DENO_KERNEL_NAME}" at ${found.path} is not ours, and an earlier replaced kernelspec is already saved at ${saved}; ` +
        "replacing it would lose one of them. Run `cdp-kernel uninstall --as-deno` to restore the saved one, or move one of the two away",
    );
    process.exit(2);
  }
  let replaced: ReplacedSpec | undefined;
  if (ours) {
    // Ours again: nothing to save, and what it replaced stays recorded.
    const previous = spec?.metadata?.replaced as Partial<ReplacedSpec> | undefined;
    if (previous?.path !== undefined) replaced = { path: previous.path, argv: stringArray(previous.argv) };
  } else {
    replaced = { path: found.path, argv: stringArray(spec?.argv) };
    mkdirSync(dirname(saved), { recursive: true });
    cpSync(found.path, saved, { recursive: true });
    writeFileSync(join(saved, ORIGIN_FILE), JSON.stringify({ path: found.path }) + "\n");
    console.log(`saved the replaced ${AS_DENO_KERNEL_NAME} kernelspec to ${saved}`);
    const launcher = replaced.argv[0];
    if (launcher !== undefined && isVersionManagerLauncher(launcher)) {
      console.warn(
        `warning: the replaced deno kernelspec started Deno through ${launcher}; a launcher like that picks the Deno ` +
          "per directory, which the saved copy's path does not (Known limits: the oracle Deno is found by DENO_ORACLE, then the saved spec)",
      );
    }
  }
  // The user data dir's own directory is replaced whole, so no file of the old spec lingers.
  rmSync(target, { recursive: true, force: true });
  return replaced;
}

function install(
  runtime: RuntimeName,
  denoCompat: boolean,
  typeStrip: TypeStripperName,
  languageService: boolean,
  checkpoints: boolean,
  name: string,
  display: string,
  pin: boolean,
  asDeno: AsDenoInstall | null,
  allowUntestedBun: boolean,
): void {
  if (!isKernelName(name)) {
    console.error(`install: invalid kernelspec name ${JSON.stringify(name)}; use letters, digits, '.', '_' and '-'`);
    process.exit(2);
  }
  const dir = join(kernelsDir(), name);
  // DENOC-015: a kernelspec named `deno` replaces Deno's own however it got that name.
  const replaced = asDeno === null ? undefined : prepareAsDeno(dir, asDeno.force);
  // The kernelspec must outlive this Node: run a copy of the package kept
  // with the Jupyter data, and name the version manager's shim (#508).
  const { origin, copy } = stableOrigin(moduleOrigin(import.meta.url), import.meta.url, jupyterDataDir(), VERSION);
  const exec = stableExecPath(process.execPath, { pin });
  mkdirSync(dir, { recursive: true });
  const spec = {
    argv: kernelArgv(hostRuntime(), exec, origin, [
      "kernel",
      "--runtime",
      runtime,
      ...(denoCompat ? ["--deno-compat"] : []),
      ...(allowUntestedBun ? ["--allow-untested-bun"] : []),
      ...(typeStrip !== "esbuild" ? ["--type-strip", typeStrip] : []),
      ...(languageService ? [] : ["--no-language-service"]),
      ...(checkpoints ? [] : ["--no-checkpoints"]),
      "--conn",
      "{connection_file}",
    ]),
    display_name: display,
    language: "typescript",
    // Interrupts arrive as interrupt_request on the control channel rather
    // than as SIGINT to this process.
    interrupt_mode: "message",
    // JupyterLab enables its visual debugger from metadata.debugger (#18);
    // only the targets driven over CDP have one.
    metadata: {
      runtime,
      denoCompat,
      version: VERSION,
      checkpoints,
      debugger: runtime === "node" || runtime === "deno",
      ...(asDeno === null ? {} : { asDeno: true, ...(replaced === undefined ? {} : { replaced }) }),
    },
  };
  writeFileSync(join(dir, "kernel.json"), JSON.stringify(spec, null, 2) + "\n");
  console.log(`installed kernelspec ${name} -> ${dir}`);
  const program = basename(process.execPath);
  if (exec !== process.execPath) {
    console.log(`runs ${program} via ${exec} (--pin to use ${process.execPath})`);
    // fnm's default alias can name another version than the one running
    // install (after `fnm use`, say). Shims (mise, volta) resolve to the
    // manager's own binary, so only fnm's link is compared.
    const target = pinnedByManager(process.execPath) === "fnm" ? realTarget(exec) : undefined;
    if (target !== undefined && target !== realTarget(process.execPath)) {
      console.warn(`note: ${exec} is ${target} now, not the ${program} running install; pass --pin to keep this one`);
    }
  }
  else if (pin) console.log(`runs ${program} at ${process.execPath} (pinned)`);
  else {
    const manager = pinnedByManager(process.execPath);
    if (manager) {
      console.log(
        manager === "fnm"
          ? `runs ${program} at ${process.execPath}: fnm has no default alias; run \`fnm default <version>\` and re-run install`
          : `runs ${program} at ${process.execPath}: ${manager} has no stable path for it, so re-run install after removing this version`,
      );
    }
  }
  if (copy) console.log(copy.copied ? `package copied to ${copy.dest}` : `package copy kept at ${copy.dest}`);
}

// Remove stable package copies that no remaining kernelspec runs. Only
// uninstall does: after an upgrade, running kernels (and the argv Jupyter
// keeps for restarting them) still use the previous version's copy.
function prune(): void {
  for (const dir of pruneStableCopies(jupyterDataDir(), installedSpecs().map((s) => s.argv))) {
    console.log(`removed unused package copy ${dir}`);
  }
}

interface InstalledSpec {
  name: string;
  dir: string;
  runtime: RuntimeName;
  version?: string;
  argv: string[];
}

// A kernelspec this package wrote: install() always records the runtime in
// metadata and passes the connection file to the kernel subcommand. Other
// kernels' specs in the same directory are left alone.
function readOwnSpec(name: string): InstalledSpec | undefined {
  const dir = join(kernelsDir(), name);
  let spec: { argv?: unknown; metadata?: { runtime?: unknown; version?: unknown } };
  try {
    spec = JSON.parse(readFileSync(join(dir, "kernel.json"), "utf8"));
  } catch {
    return undefined;
  }
  const argv = Array.isArray(spec.argv) ? spec.argv : [];
  const runtime = spec.metadata?.runtime;
  if (!isRuntime(runtime) || !argv.includes("kernel") || !argv.includes("{connection_file}")) return undefined;
  const version = typeof spec.metadata?.version === "string" ? spec.metadata.version : undefined;
  return { name, dir, runtime, version, argv: argv.filter((a) => typeof a === "string") };
}

function installedSpecs(): InstalledSpec[] {
  const root = kernelsDir();
  if (!existsSync(root)) return [];
  return readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => readOwnSpec(entry.name))
    .filter((spec) => spec !== undefined)
    .sort((a, b) => a.name.localeCompare(b.name));
}

function list(): void {
  const specs = installedSpecs();
  if (specs.length === 0) {
    console.log(`no cdp-kernel kernelspecs in ${kernelsDir()}`);
    return;
  }
  const width = Math.max(...specs.map((s) => s.name.length));
  for (const s of specs) {
    console.log(`${s.name.padEnd(width)}  ${s.runtime.padEnd(7)}  ${(s.version ?? "-").padEnd(7)}  ${s.dir}`);
  }
}

function uninstall(names: string[], all: boolean): void {
  if (all) names = installedSpecs().map((s) => s.name);
  else if (names.length === 0) {
    console.error("uninstall: name the kernelspecs to remove, or pass --all. Installed:");
    list();
    process.exit(2);
  }
  let failed = false;
  for (const name of names) {
    const valid = isKernelName(name);
    const spec = valid ? readOwnSpec(name) : undefined;
    if (!spec) {
      const exists = valid && existsSync(join(kernelsDir(), name));
      console.error(
        exists
          ? `uninstall: ${name} wasn't installed by cdp-kernel; leaving it (use jupyter kernelspec remove)`
          : `uninstall: no kernelspec ${name} in ${kernelsDir()}`,
      );
      failed = true;
      continue;
    }
    // DENOC-015: our as-deno spec takes the saved one back with it.
    if (name === AS_DENO_KERNEL_NAME && readSpecFile(spec.dir)?.metadata?.asDeno === true) {
      if (!removeAsDenoSpec(spec.dir)) failed = true;
      continue;
    }
    rmSync(spec.dir, { recursive: true, force: true });
    console.log(`removed kernelspec ${name} (${spec.dir})`);
  }
  prune();
  if (all && names.length === 0) console.log(`no cdp-kernel kernelspecs in ${kernelsDir()}`);
  if (failed) process.exit(1);
}

/** DENOC-015 (N9): removes our `deno` kernelspec and puts the saved one back where it came from, if that spot is free. */
function uninstallAsDeno(): void {
  const dir = join(kernelsDir(), AS_DENO_KERNEL_NAME);
  const spec = readSpecFile(dir);
  if (spec === undefined || spec.metadata?.asDeno !== true) {
    console.error(
      existsSync(dir)
        ? `uninstall: the ${AS_DENO_KERNEL_NAME} kernelspec at ${dir} wasn't installed by cdp-kernel --as-deno; leaving it`
        : `uninstall: no cdp-kernel ${AS_DENO_KERNEL_NAME} kernelspec in ${kernelsDir()}`,
    );
    process.exit(1);
  }
  if (!removeAsDenoSpec(dir)) process.exit(1);
  prune();
}

/** The saved copy's recorded origin, or the reason it cannot be restored. */
function savedOrigin(saved: string): { origin: string } | { error: string } {
  for (const file of [KERNELSPEC_FILE, ORIGIN_FILE]) {
    try {
      JSON.parse(readFileSync(join(saved, file), "utf8"));
    } catch (err) {
      return { error: `cannot read ${join(saved, file)}: ${err instanceof Error ? err.message : String(err)}` };
    }
  }
  const parsed = JSON.parse(readFileSync(join(saved, ORIGIN_FILE), "utf8")) as { path?: unknown };
  return typeof parsed.path === "string" ? { origin: parsed.path } : { error: `${join(saved, ORIGIN_FILE)} has no path` };
}

/**
 * DENOC-015 (N9, R7): copies the saved kernelspec to a sibling temp directory of `origin` and renames it into place.
 * When `origin` is `ours`, our spec is moved aside first and put back if the rename fails. Throws on any failure,
 * leaving `ours` as it was.
 */
function restoreSaved(saved: string, origin: string, ours: string): void {
  mkdirSync(dirname(origin), { recursive: true });
  const staged = mkdtempSync(join(dirname(origin), `.${basename(origin)}-restore-`));
  try {
    cpSync(saved, staged, { recursive: true });
    rmSync(join(staged, ORIGIN_FILE), { force: true });
    if (origin !== ours) {
      renameSync(staged, origin);
      return;
    }
    const aside = `${staged}-ours`;
    renameSync(ours, aside);
    try {
      renameSync(staged, origin);
    } catch (err) {
      renameSync(aside, ours);
      throw err;
    }
    rmSync(aside, { recursive: true, force: true });
  } catch (err) {
    rmSync(staged, { recursive: true, force: true });
    throw err;
  }
}

/**
 * DENOC-015 (N9, R7): puts the saved `deno` kernelspec back where it came from, then removes ours. Anything that stops the
 * restore (an unreadable saved copy, an unwritable origin) leaves ours in place and returns false with the cause.
 * An origin that already holds a different spec keeps the saved copy and says where it is.
 */
function removeAsDenoSpec(dir: string): boolean {
  const saved = savedKernelspecDir(jupyterDataDir(), AS_DENO_KERNEL_NAME);
  if (!existsSync(saved)) {
    rmSync(dir, { recursive: true, force: true });
    console.log(`removed kernelspec ${AS_DENO_KERNEL_NAME} (${dir})`);
    return true;
  }
  const found = savedOrigin(saved);
  if ("error" in found) {
    console.error(`uninstall: ${found.error}; leaving ${dir} and the saved copy`);
    return false;
  }
  const { origin } = found;
  let restored = false;
  if (origin !== dir && existsSync(join(origin, KERNELSPEC_FILE))) {
    const same = readFileSync(join(origin, KERNELSPEC_FILE), "utf8") === readFileSync(join(saved, KERNELSPEC_FILE), "utf8");
    if (!same) {
      console.log(`not restoring the saved ${AS_DENO_KERNEL_NAME} kernelspec: ${origin} already holds a different kernelspec; the saved copy stays at ${saved}`);
      rmSync(dir, { recursive: true, force: true });
      console.log(`removed kernelspec ${AS_DENO_KERNEL_NAME} (${dir})`);
      return true;
    }
    console.log(`not restoring the saved ${AS_DENO_KERNEL_NAME} kernelspec: ${origin} already holds it`);
  } else {
    try {
      restoreSaved(saved, origin, dir);
    } catch (err) {
      console.error(`uninstall: cannot restore the saved ${AS_DENO_KERNEL_NAME} kernelspec to ${origin}: ${err instanceof Error ? err.message : String(err)}; leaving ${dir} and the saved copy`);
      return false;
    }
    restored = true;
    console.log(`restored kernelspec ${AS_DENO_KERNEL_NAME} to ${origin}`);
  }
  if (origin !== dir || !restored) {
    rmSync(dir, { recursive: true, force: true });
    console.log(`removed kernelspec ${AS_DENO_KERNEL_NAME} (${dir})`);
  }
  rmSync(saved, { recursive: true, force: true });
  return true;
}


const USAGE =
  "usage: cdp-kernel install [--runtime node|deno|bun|workerd|celld] [--deno-compat] [--type-strip esbuild|sucrase] [--no-language-service] [--no-checkpoints] [--pin] | install --runtime bun --as-deno [--force] [--allow-untested-bun] | list | uninstall [NAME...] [--all] | uninstall --as-deno | kernel --runtime node|deno|bun|workerd|celld [--no-checkpoints] [--deno-compat] [--allow-untested-bun] --conn FILE | version";

/** The command line, or exit 2 with the usage when it doesn't parse (an unknown option, a missing value). */
function parseCommandLine() {
  try {
    return parseArgs({
      allowPositionals: true,
      options: {
        runtime: { type: "string", default: "node" },
        conn: { type: "string" },
        name: { type: "string" },
        display: { type: "string" },
        all: { type: "boolean", default: false },
        "deno-compat": { type: "boolean", default: false },
        "type-strip": { type: "string", default: "esbuild" },
        "no-language-service": { type: "boolean", default: false },
        "no-checkpoints": { type: "boolean", default: false },
        pin: { type: "boolean", default: false },
        "as-deno": { type: "boolean", default: false },
        force: { type: "boolean", default: false },
        "allow-untested-bun": { type: "boolean", default: false },
        "deno-test-hooks": { type: "string" },
        help: { type: "boolean", short: "h", default: false },
      },
    });
  } catch (err) {
    console.error(`cdp-kernel: ${err instanceof Error ? err.message.split(". ")[0] : String(err)}`);
    console.error(USAGE);
    process.exit(2);
  }
}

const { positionals, values } = parseCommandLine();
if (values.help || positionals[0] === "help") {
  console.log(USAGE);
  process.exit(0);
}

const runtime = values.runtime;
if (!isRuntime(runtime)) {
  console.error(`unknown runtime ${runtime}; expected node, deno, bun, workerd or celld`);
  process.exit(2);
}

const typeStrip = values["type-strip"];
if (!isTypeStripperName(typeStrip)) {
  console.error(`unknown type stripper ${typeStrip}; expected esbuild or sucrase`);
  process.exit(2);
}

const languageService = values["no-language-service"] !== true;
const checkpoints = values["no-checkpoints"] !== true;
if (!checkpoints && runtime !== NO_CHECKPOINTS_RUNTIME) {
  console.error(NO_CHECKPOINTS_ONLY_BUN);
  process.exit(2);
}

const asDeno = values["as-deno"] === true;
const asDenoWrongRuntime = positionals[0] === "install" && runtime !== AS_DENO_RUNTIME;
if (asDeno && (asDenoWrongRuntime || values.name !== undefined || !["install", "uninstall"].includes(positionals[0] ?? ""))) {
  console.error(AS_DENO_USAGE);
  process.exit(2);
}
// DENOC-015: `--name deno` is the same kernelspec as `--as-deno` writes, so it takes the same guard and `--force`.
const installsDenoSpec = asDeno || (positionals[0] === "install" && values.name === AS_DENO_KERNEL_NAME);
if (values.force === true && !installsDenoSpec) {
  console.error("--force is only valid with --as-deno or --name deno");
  process.exit(2);
}

// Deno targets have the real namespace; the shim is for Node and Bun.
const denoCompat = (values["deno-compat"] === true && (runtime === "node" || runtime === AS_DENO_RUNTIME)) || asDeno;
const allowUntestedBun = values["allow-untested-bun"] === true;
if (allowUntestedBun && !(runtime === AS_DENO_RUNTIME && denoCompat)) {
  console.error(ALLOW_UNTESTED_ONLY);
  process.exit(2);
}
// N16: a hooks module is for the Bun compat kernel, and only from this package's test/ directory.
let denoTestHooks: string | undefined;
if (values["deno-test-hooks"] !== undefined) {
  if (positionals[0] !== "kernel" || runtime !== AS_DENO_RUNTIME || !denoCompat) {
    console.error(`--deno-test-hooks is only valid with kernel --runtime ${AS_DENO_RUNTIME} --deno-compat`);
    process.exit(2);
  }
  try {
    denoTestHooks = checkDenoTestHooks(values["deno-test-hooks"]);
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(2);
  }
}

switch (positionals[0]) {
  case "install": {
    const suffix = (denoCompat ? "-deno" : "") + (checkpoints ? "" : NO_CHECKPOINTS_SUFFIX);
    install(
      runtime,
      denoCompat,
      typeStrip,
      languageService,
      checkpoints,
      asDeno ? AS_DENO_KERNEL_NAME : values.name ?? `cdp-${runtime}${suffix}`,
      values.display ??
        (asDeno
          ? AS_DENO_DISPLAY_NAME
          : `TypeScript (cdp-kernel, ${runtime}${denoCompat ? ", Deno compat" : ""})${checkpoints ? "" : NO_CHECKPOINTS_DISPLAY_SUFFIX}`),
      values.pin === true,
      installsDenoSpec ? { force: values.force === true } : null,
      allowUntestedBun,
    );
    break;
  }
  case "kernel": {
    if (!values.conn) {
      console.error("kernel: --conn CONNECTION_FILE is required");
      process.exit(2);
    }
    if (runtime === AS_DENO_RUNTIME && denoCompat) {
      // DENOC-022: refuse before any runtime is spawned.
      try {
        await assertTestedBun(undefined, allowUntestedBun);
      } catch (err) {
        console.error(err instanceof Error ? err.message : String(err));
        process.exit(1);
      }
    }
    const kernel = new Kernel(parseConnectionInfo(readFileSync(values.conn, "utf8")), runtime, {
      denoCompat,
      typeStrip,
      languageService,
      checkpoints,
      allowUntestedBun,
      denoTestHooks,
    });
    await kernel.run();
    break;
  }
  case "list":
    list();
    break;
  case "uninstall":
    if (asDeno) {
      uninstallAsDeno();
      break;
    }
    uninstall([...positionals.slice(1), ...(values.name ? [values.name] : [])], values.all === true);
    break;
  case "version":
    console.log(VERSION);
    break;
  default:
    console.error(USAGE);
    process.exit(2);
}
