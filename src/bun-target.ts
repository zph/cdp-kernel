// The Bun target (#7). Bun's --inspect speaks the WebKit Inspector Protocol,
// which has no replMode, Runtime.addBinding or Runtime.terminateExecution, so
// Bun isn't driven over an inspector at all. The host sends requests over a
// private pipe (fd 3) to runtime/bun-channel.mjs, which evaluates cells
// in-process (transformCellForEval). Output ordering is the CDP targets':
// stdout and stderr are pipes, ordered against channel messages by the
// bootstrap's barrier markers.

import { Buffer } from "node:buffer";
import { randomBytes } from "node:crypto";
import process from "node:process";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { readFileSync, realpathSync } from "node:fs";
import { dirname, join, relative, resolve, isAbsolute } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { Duplex } from "node:stream";
import { asEvaluateResult, type CdpParams, type EvaluateResult, type RemoteObject } from "./cdp.ts";
import { transformCellForEval } from "./transform.ts";
import { runtimeDir, VERSION } from "./package.ts";
import { TESTED_BUN_VERSION } from "./bun-version.ts";
import { parseJsonc } from "./deno-config.ts";
import { descendantPids, interruptTargets, killOnExit, reapGroup } from "./children.ts";
import { Gates, Interrupted, isTargetMessage, type KernelTarget, parseBundle, PipeDemux, type TargetEvents, type TargetMessage } from "./target.ts";
import {
  type CellContext,
  type CellInfo,
  type CellNotice,
  type ExitReason,
  type ResultError,
  type RestoreReport,
  RuntimeExited,
  type TargetUsage,
  withStartTimeout,
} from "./target-api.ts";
import { processUsage } from "./usage.ts";
import { encodeFrame, FrameReader } from "../runtime/frames.mjs";
import {
  type Binding,
  BindingKind,
  type Checkpoint,
  CHECKPOINT_BINDING_MAX_BYTES,
  CHECKPOINT_SINGLE_MAX_BYTES,
  CheckpointPhase,
  type CheckpointPhaseName,
  type CheckpointStore,
  type CellStatusName,
  CellStatus,
} from "./checkpoints.ts";

/**
 * How long an interrupted target has to answer a ping. A cell waiting on a
 * promise leaves the event loop free, so the answer is near-instant; a busy
 * one can't answer at all.
 */
export const INTERRUPT_GRACE_MS = 500;

export const RESTART_NOTE =
  "[cdp-kernel] bun was busy and can't be interrupted in place, so it was stopped; " +
  "it restarts on the next cell, which says what state it restored (BUNK-019, BUNK-021)";

/** BUNK-022: the longest the host waits for the runtime's pipes to end, and again for output to drain, after it exits. */
export const EXIT_DRAIN_MAX_MS = 2_000;

/** BUNK-041: a restore that has not replied by then counts as a failure (a liveness bound, not a speed promise). */
export const RESTORE_TIMEOUT_MS = 60_000;

/** BUNK-027: random bytes in the per-session marker nonce (hex-encoded, so twice as many characters). */
export const MARKER_NONCE_BYTES = 8;

/** BUNK-027: the most characters of a rejected fd 3 frame the host logs. */
export const LOG_FRAME_MAX_CHARS = 80;
const LOG_PREFIX = "[cdp-kernel]";

/** BUNK-040: bun must not install a bare import behind the notebook's back. */
export const BUN_NO_INSTALL_FLAG = "--no-install";

/** Ops whose reply is followed by raw bytes on fd 3. */
export const BINARY_REPLY_OPS: ReadonlySet<string> = new Set<string>(["checkpoint"]);

/** BUNK-012: the call a failed cell's notice tells the user to make. */
export const ROLLBACK_CALL = "await jupyter.rollback()";

/** BUNK-008: the answer to a rollback or listing call when no store exists. */
export const CHECKPOINTS_OFF_MESSAGE = "checkpoints are off: the kernel was started with --no-checkpoints";

/** BUNK-015: the answer to rollback() when no failed cell has a kept pre-cell checkpoint. */
export const NO_FAILED_CELL_MESSAGE = "no failed cell has a kept checkpoint";

/** BUNK-012, BUNK-015: rollback() refused because the most recent failed cell has no kept pre-cell checkpoint. */
export const noCheckpointForLatestFailedMessage = (latest: number, keptFailed: number[]): string =>
  `the most recent failed cell [${latest}] has no kept checkpoint; failed cells whose pre-cell checkpoints are kept: ${keptFailed.map((c) => `[${c}]`).join(", ")}; use \`await jupyter.rollback({ to: n })\` to restore one of them`;

/** BUNK-041: why every checkpoint of a runtime that died straight after restoring is not restored from. */
export const DIED_AFTER_RESTORE_REASON = "the runtime died after restoring, before any cell completed";

/** Ops a test's `trace` hook is told about, as `<op>-sent` (BUNK-004); it also hears `checkpoint-started` (BUNK-042). */
const TRACED_OPS: ReadonlySet<string> = new Set(["checkpoint", "eval"]);

/** Frames the runtime sends outside the request/reply pairs. */
const CKPT_START_KIND = "ckptStart";
const CALL_KIND = "call";
const CALL_REPLY_OP = "callReply";
const CALL_REBASE_OP = "rebase";
const REBASE_OUTSIDE_CELL_MESSAGE = "a checkpoint can only be replaced while a cell is running";

/** Internal, tests only: forces a checkpoint phase to fail, and observes the order of host writes. */
export interface BunTestHooks {
  checkpointFails?: CheckpointPhaseName;
  /** BUNK-042: the host applies each ckptStart frame only once this settles, so an interrupt can begin before it. */
  deferCkptStart?: Promise<void>;
  trace?: (event: string) => void;
  /** BUNK-041: the runtime dies, or never answers, when the new runtime is asked to restore. */
  restore?: "exit" | "hang";
  /**
   * BUNK-042, BUNK-043: forwarded once, on the first checkpoint request of `phase` (and of cell `count`, if given):
   * the runtime exits, or spins after ckptStart (writing `spin`) while the `hold` file exists.
   */
  runtimeCheckpoint?: { phase: CheckpointPhaseName; count?: number; exit?: true; hold?: string; spin?: string };
}

/** BUNK-042: the checkpoint request in flight, and what an interrupt did to it. */
interface CheckpointInFlight {
  /** The request id: ckptStart names it. */
  id: number;
  started: boolean;
  interrupted: boolean;
  escalation?: ReturnType<typeof setTimeout>;
}

/** Rejects a request whose reply the host no longer waits for. */
class Abandoned extends Error {}

type Pending = { op: string; resolve: (reply: CdpParams) => void; reject: (err: Error) => void };

function isDuplex(stream: unknown): stream is Duplex {
  return typeof (stream as Duplex | null)?.write === "function" && typeof (stream as Duplex | null)?.on === "function";
}

type StreamMessage = { kind: "stream"; name: "stdout" | "stderr"; text: string; barrier: number; owned?: boolean };

function isStreamMessage(msg: unknown): msg is StreamMessage {
  return isRecord(msg) && msg.kind === "stream" && (msg.name === "stdout" || msg.name === "stderr") &&
    typeof msg.text === "string" && typeof msg.barrier === "number";
}

type LateMessage = { kind: "late"; cell: number; name: "stdout" | "stderr"; text: string; barrier: number };

function isLateMessage(msg: unknown): msg is LateMessage {
  return isRecord(msg) && msg.kind === "late" && typeof msg.cell === "number" &&
    (msg.name === "stdout" || msg.name === "stderr") && typeof msg.text === "string" && typeof msg.barrier === "number";
}

/** Resolves when `stream` ends or closes, whichever comes first. */
function streamEnded(stream: NodeJS.EventEmitter): Promise<void> {
  return new Promise((resolve) => {
    stream.once("end", resolve);
    stream.once("close", resolve);
  });
}

function isRecord(value: unknown): value is CdpParams {
  return typeof value === "object" && value !== null;
}

/** DENOC-020: compat mode's launch flags: no `.env` loading (R7), no macros (R2, DENOC-019), and no project bunfig (N5). */
export const BUN_COMPAT_FLAGS = ["--no-env-file", "--no-macros"] as const;
export const BUN_CONFIG_FLAG_PREFIX = "--config=";
/** The empty bunfig shipped in runtime/ (src/package.ts RUNTIME_FILES). */
export const BUNFIG_EMPTY_FILE = "bunfig-empty.toml";
/** DENOC-020: kernel settings travel as this argument and its base64url(JSON) value, never in the environment. */
export const CDPK_CONFIG_ARG = "--cdpk-config";
const BUN_PROGRAM = "bun";
const BUN_VERSION_FLAG = "--version";
const BUN_VERSION_PROBE_TIMEOUT_MS = 10_000;
const DENO_CONFIG_LOCK_DEFAULT = "deno.lock";
const PACKAGE_TEST_DIR = "../test/";
const DENO_TEST_HOOKS_FLAG = "--deno-test-hooks";

export interface BunCompatArgs {
  /** Absolute path of the empty bunfig. */
  bunfig: string;
  /** The base64url(JSON) kernel settings. */
  config: string;
}

export function bunLaunchCommand(bootstrap: string, executable?: string, compat?: BunCompatArgs): { cmd: string; args: string[] } {
  // --no-install: a bare import that isn't installed fails instead of being
  // fetched (BUNK-040). Bun still reads the notebook's bunfig.toml and
  // package.json. npm: and jsr: imports install through an explicit
  // `bun add --exact` in runtime/node-hooks.mjs, unaffected by this flag.
  const cmd = executable ?? BUN_PROGRAM;
  if (compat === undefined) return { cmd, args: [BUN_NO_INSTALL_FLAG, bootstrap] };
  // DENOC-020
  return {
    cmd,
    args: [BUN_NO_INSTALL_FLAG, ...BUN_COMPAT_FLAGS, `${BUN_CONFIG_FLAG_PREFIX}${compat.bunfig}`, bootstrap, CDPK_CONFIG_ARG, compat.config],
  };
}

/** DENOC-020: how the Bun target is launched as the Deno-compatible kernel. */
export interface BunCompatOptions {
  /** The notebook's deno.json(c), or null outside a Deno project. */
  configPath: string | null;
  /** DENOC-003: a project config exists but was rejected; every remote, jsr: and npm: import then fails naming it. */
  configError?: { path: string; reason: string };
  /** DENOC-022: run a Bun other than TESTED_BUN_VERSION. */
  allowUntestedBun?: boolean;
  /** N16: absolute path of a module under test/ that bootstrap imports before installing the loader. */
  testHooks?: string;
}

/** The settings bootstrap reads from CDPK_CONFIG_ARG (D11, section 17.5). */
export interface CdpkCompatConfig {
  compat: true;
  version: string;
  configPath: string | null;
  importMap: { json: unknown; url: string } | null;
  lockPath: string | null;
  configError?: { path: string; reason: string };
  testHooks?: string;
}

function isRecordValue(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** DENOC-001, DENOC-003: the import map and lockfile the config names (D3, D5), read by the host. */
export function compatConfigFor(options: BunCompatOptions): CdpkCompatConfig {
  const base: CdpkCompatConfig = { compat: true, version: VERSION, configPath: options.configPath, importMap: null, lockPath: null };
  if (options.testHooks !== undefined) base.testHooks = options.testHooks;
  const { configPath } = options;
  // DENOC-003: the loader fails every remote import for this config rather than running unlocked.
  if (options.configError !== undefined) {
    base.configError = options.configError;
    return base;
  }
  if (configPath === null) return base;
  const dir = dirname(configPath);
  let config: unknown;
  try {
    config = parseJsonc(readFileSync(configPath, "utf8"));
  } catch (err) {
    throw new Error(`cannot read Deno config ${configPath}: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (!isRecordValue(config)) return base;
  const { importMap, imports, scopes, lock } = config;
  if (typeof importMap === "string") {
    const file = resolve(dir, importMap);
    try {
      base.importMap = { json: parseJsonc(readFileSync(file, "utf8")), url: pathToFileURL(file).href };
    } catch (err) {
      throw new Error(`cannot read import map ${file} named by ${configPath}: ${err instanceof Error ? err.message : String(err)}`);
    }
  } else if (imports !== undefined || scopes !== undefined) {
    base.importMap = { json: { imports, scopes }, url: pathToFileURL(configPath).href };
  }
  if (lock === false) base.lockPath = null;
  else if (typeof lock === "string") base.lockPath = resolve(dir, lock);
  else if (isRecordValue(lock) && typeof lock.path === "string") base.lockPath = resolve(dir, lock.path);
  else base.lockPath = join(dir, DENO_CONFIG_LOCK_DEFAULT);
  return base;
}

/**
 * DENOC-022: refuses (naming both versions) a Bun that is not TESTED_BUN_VERSION unless `allowUntested`.
 * `<exe> --version` runs before every runtime start: the Bun on PATH can change while the host lives.
 */
export async function assertTestedBun(executable: string | undefined, allowUntested: boolean): Promise<void> {
  const exe = executable ?? BUN_PROGRAM;
  const found = await new Promise<string>((resolveProbe, reject) => {
    execFile(exe, [BUN_VERSION_FLAG], { timeout: BUN_VERSION_PROBE_TIMEOUT_MS }, (err, stdout) => {
      if (err) reject(new Error(`could not run \`${exe} ${BUN_VERSION_FLAG}\`: ${err.message}`));
      else resolveProbe(stdout.trim());
    });
  });
  if (found !== TESTED_BUN_VERSION && !allowUntested) {
    throw new Error(`DENOC-022: Bun ${found} is not the tested Bun ${TESTED_BUN_VERSION}; install it or pass --allow-untested-bun`);
  }
}

/**
 * N16: `path` resolved with links followed, when it is a file inside this package's own test/ directory.
 * A published package has no test/, so nothing passes there. Throws a message for the usage error otherwise.
 */
export function checkDenoTestHooks(path: string): string {
  const refusal = new Error(`${DENO_TEST_HOOKS_FLAG} ${path} is not a file inside this package's own test/ directory`);
  let real: string;
  let testDir: string;
  try {
    real = realpathSync(path);
    testDir = realpathSync(fileURLToPath(new URL(PACKAGE_TEST_DIR, import.meta.url)));
  } catch (err) {
    throw new Error(refusal.message, { cause: err });
  }
  const rel = relative(testDir, real);
  if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) throw refusal;
  return real;
}

/**
 * markerNonce, psCommand and psTimeoutMs are for tests only: a fixed nonce, the program that lists processes
 * (BUNK-039), and its time bound (default DESCENDANT_LOOKUP_TIMEOUT_MS).
 * checkpoints is the kernel's store (BUNK-008: none when checkpoints are off); interruptGraceMs, restoreTimeoutMs
 * and testHooks are for tests only.
 */
export interface BunLaunchOptions {
  cwd?: string;
  executable?: string;
  startTimeoutMs?: number;
  markerNonce?: string;
  psCommand?: string;
  psTimeoutMs?: number;
  checkpoints?: CheckpointStore;
  interruptGraceMs?: number;
  restoreTimeoutMs?: number;
  testHooks?: BunTestHooks;
  /** DENOC-020: launch as the Deno-compatible runtime (`--deno-compat`). Restore and respawn reuse it. */
  compat?: BunCompatOptions;
}

export class BunTarget implements KernelTarget {
  readonly runtime = "bun";
  readonly versions = { runtime: "", engine: "" };
  /** BUNK-021: the kernel tells the user what came back after a death. */
  readonly restoresState = true;
  /** BUNK-019..021, BUNK-041: set by launch. */
  restored?: RestoreReport;
  readonly transform = transformCellForEval;
  readonly #child: ChildProcess;
  readonly #channel: Duplex;
  readonly #stdout: PipeDemux;
  readonly #stderr: PipeDemux;
  readonly #nonce: string;
  readonly #gates = new Gates();
  readonly #pending = new Map<number, Pending>();
  #nextId = 0;
  /** Ids of requests interrupt() may cut short: eval and comm. */
  readonly #interruptibleIds = new Set<number>();
  #exitedOnce = false;
  #messages: Promise<void> = Promise.resolve();
  #deliveryFaults = 0;
  /** Counts interrupt() calls: a call that saw one start during it was interrupted (#417). */
  #interrupts = 0;
  /** Cells running: a comm handler that starts with none gets its own jupyter.signal (#421). */
  #cells = 0;
  /** BUNK-037: evaluate calls begun so far; an interrupt's descendant SIGINT only goes to the cell it was sent for. */
  #evaluations = 0;
  /**
   * BUNK-037: bun's descendants when the runtime was last idle (ready, or the previous cell ended); undefined when
   * that lookup failed. The next cell is not dispatched until it settles, so the cell's own children are never in it.
   */
  #descendantSnapshot: Promise<Set<number> | undefined> | null = null;
  /** Swapped from the private restore sink to the kernel's once the restore has succeeded (BUNK-041). */
  #events: TargetEvents;
  /** Settles when #exited has finished, so a failed restore attempt can be waited out. */
  readonly #exitFinished: Promise<void>;
  #finishExit: () => void = () => {};
  readonly #ended: Promise<unknown>;
  #exitError: RuntimeExited | undefined;
  #groupReaped = false;
  #stdinErrors = 0;
  #stopNote: string | undefined;
  #stopReason: ExitReason | undefined;
  #store: CheckpointStore | undefined;
  /** The store's number for this runtime process. */
  #storeRuntime = 0;
  /** BUNK-041: the checkpoint this runtime was restored from, until it has completed a cell. */
  #restoredFrom: number | undefined;
  #cellCompleted = false;
  #graceMs = INTERRUPT_GRACE_MS;
  #hooks: BunTestHooks | undefined;
  #ckpt: CheckpointInFlight | null = null;
  /** BUNK-021: the executionCount of the last evaluate since the previous checkpoint; null when silent or none. */
  #lastEvaluate: number | null = null;
  #psCommand: string | undefined;
  #psTimeoutMs: number | undefined;
  /** BUNK-038: the sequence number of the cell now running, which an interrupt's abort names. */
  #runningCell: number | undefined;
  readonly #startedAt = Date.now();

  private constructor(child: ChildProcess, channel: Duplex, events: TargetEvents, nonce: string) {
    this.#nonce = nonce;
    this.#child = child;
    this.#channel = channel;
    this.#events = events;
    this.#exitFinished = new Promise((resolve) => (this.#finishExit = resolve));
    this.#ended = Promise.all([streamEnded(child.stdout!), streamEnded(child.stderr!), streamEnded(channel)]);
    // BUNK-036: a closed or broken stdin must not crash the host.
    child.stdin?.on("error", (err) => {
      this.#stdinErrors++;
      console.error(`${LOG_PREFIX} writing to bun's stdin failed: ${err.message}`);
    });
    const options = { nonce: this.#nonce };
    this.#stdout = new PipeDemux((text) => this.#events.stream("stdout", text), (n) => this.#gates.wait(n), null, options);
    this.#stderr = new PipeDemux((text) => this.#events.stream("stderr", text), (n) => this.#gates.wait(n), null, options);
  }

  /**
   * BUNK-019, BUNK-020: when the store holds a checkpoint, its deep copies are restored into the new runtime
   * before launch resolves. BUNK-041: a restore that fails, kills the runtime or hangs falls back to one clean runtime.
   */
  static async launch(events: TargetEvents, options: BunLaunchOptions = {}): Promise<BunTarget> {
    const store = options.checkpoints;
    const source = store?.newest();
    if (store === undefined || source === undefined) {
      const target = await BunTarget.#spawn(events, options);
      target.restored = { from: null, restored: [], lost: [] };
      return target;
    }
    const from = { count: source.count, phase: source.phase, cellStatus: store.statusOf(source.count) ?? null };
    const failed = async (why: string): Promise<BunTarget> => {
      const target = await BunTarget.#spawn(events, options);
      target.restored = {
        from,
        restored: [],
        lost: [...source.bindings].map(([name, binding]) => ({ name, cell: binding.lastAssignedBy })),
        failure: why,
      };
      return target;
    };
    if (source.unrestorable !== undefined) return failed(source.unrestorable);
    // BUNK-041: the attempt's exit is swallowed, so the kernel sees no second exit and its reset reason stays the original.
    const attempt = await BunTarget.#spawn(restoreSink(events), options);
    // Tests only: spent by this attempt, so a later death restores normally.
    const restoreHook = options.testHooks?.restore;
    if (options.testHooks !== undefined) options.testHooks.restore = undefined;
    try {
      const { restored, lost, refs } = await attempt.#restoreFrom(source, options.restoreTimeoutMs ?? RESTORE_TIMEOUT_MS, restoreHook);
      // The runtime died just after replying: its exit went to the private sink.
      if (attempt.#exitedOnce) throw new Error(`${attempt.#exitError?.message ?? "bun exited"} after restoring`);
      attempt.#events = events;
      attempt.#restoredFrom = source.id;
      attempt.restored = {
        from,
        restored,
        lost: [...refs, ...lost].map((name) => ({ name, cell: source.bindings.get(name)?.lastAssignedBy ?? null })),
      };
      return attempt;
    } catch (err) {
      const why = `restore failed: ${err instanceof Error ? err.message : String(err)}`;
      console.error(`${LOG_PREFIX} ${why}; starting a clean bun`);
      store.markUnrestorable(source.id, why);
      attempt.#killGroup();
      await attempt.#exitFinished;
      return failed(why);
    }
  }

  static async #spawn(events: TargetEvents, options: BunLaunchOptions): Promise<BunTarget> {
    const runtime = await runtimeDir(new URL("../runtime/", import.meta.url).href);
    const bootstrap = join(runtime, "bootstrap.mjs");
    const compat = options.compat;
    let env: Record<string, string | undefined>;
    let launch: { cmd: string; args: string[] };
    if (compat === undefined) {
      launch = bunLaunchCommand(bootstrap, options.executable);
      env = { ...process.env, FORCE_COLOR: "1" };
      env.CDPK_VERSION = VERSION; // jupyter.version (#531)
      delete env.NO_COLOR;
    } else {
      // DENOC-020, DENOC-022: the host's environment unchanged; settings travel in argv.
      await assertTestedBun(options.executable, compat.allowUntestedBun === true);
      const config = Buffer.from(JSON.stringify(compatConfigFor(compat))).toString("base64url");
      launch = bunLaunchCommand(bootstrap, options.executable, { bunfig: join(runtime, BUNFIG_EMPTY_FILE), config });
      env = process.env;
    }
    const { cmd, args } = launch;
    const child = spawn(cmd, args, { cwd: options.cwd, stdio: ["pipe", "pipe", "pipe", "pipe"], env, detached: true });
    const channel = child.stdio[3];
    if (!child.stdout || !child.stderr || !isDuplex(channel)) {
      child.kill("SIGKILL");
      throw new Error("could not open the pipes to bun");
    }
    const nonce = options.markerNonce ?? randomBytes(MARKER_NONCE_BYTES).toString("hex");
    const target = new BunTarget(child, channel, events, nonce);
    target.#psCommand = options.psCommand;
    target.#psTimeoutMs = options.psTimeoutMs;
    target.#store = options.checkpoints;
    target.#storeRuntime = options.checkpoints?.newRuntime() ?? 0;
    target.#graceMs = options.interruptGraceMs ?? INTERRUPT_GRACE_MS;
    target.#hooks = options.testHooks;
    // BUNK-023: bun leads its own process group, so one signal reaches everything a cell started.
    killOnExit(child, () => target.#killGroup());
    if (child.pid !== undefined) reapGroup(child.pid, child);
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => target.#stdout.push(chunk));

    const ready = new Promise<CdpParams>((resolve, reject) => {
      let early = "";
      const onEarly = (chunk: string) => (early += chunk);
      child.stderr?.on("data", onEarly);
      target.#onReady = (msg) => {
        child.stderr?.off("data", onEarly);
        if (early) target.#stderr.push(early);
        child.stderr?.on("data", (chunk: string) => target.#stderr.push(chunk));
        resolve(msg);
      };
      child.once("error", reject);
      child.once("exit", (code) => reject(new Error(`${cmd} exited (${code}) before it was ready:\n${early}`)));
    });
    target.#readChannel();
    child.once("exit", (code, signal) => void target.#exited(code, signal));

    let versions: unknown;
    try {
      // A bun that stays up but never says it's ready is stopped (#336).
      ({ versions } = await withStartTimeout(ready, cmd, options.startTimeoutMs));
    } catch (err) {
      target.#killGroup();
      throw err;
    }
    if (isRecord(versions)) Object.assign(target.versions, versions);
    // DENOC-022: the runtime says which Bun it is, whatever `<exe> --version` answered.
    if (compat !== undefined && compat.allowUntestedBun !== true) {
      const reported = isRecord(versions) ? versions.bun : undefined;
      if (reported !== TESTED_BUN_VERSION) {
        target.#killGroup();
        await target.#exitFinished;
        throw new Error(
          `DENOC-022: the runtime reports Bun ${typeof reported === "string" ? reported : "no version"}, not the tested Bun ${TESTED_BUN_VERSION}; install it or pass --allow-untested-bun`,
        );
      }
    }
    try {
      await target.#request("hello", { nonce: target.#nonce });
    } catch (err) {
      target.#killGroup();
      throw err;
    }
    // BUNK-037: a new runtime needs its own snapshot, however it came to be (first launch, restore, respawn).
    target.#snapshotDescendants();
    return target;
  }

  /** BUNK-037: lists bun's descendants now; a failure is logged naming the cause and leaves no snapshot. */
  #snapshotDescendants(): void {
    const pid = this.#child.pid;
    if (pid === undefined) return;
    this.#descendantSnapshot = descendantPids(pid, { command: this.#psCommand, timeoutMs: this.#psTimeoutMs }).then(
      (pids) => new Set(pids),
      (err) => {
        console.error(`${LOG_PREFIX} could not take the descendant snapshot before the cell: ${String(err)}`);
        return undefined;
      },
    );
  }

  #onReady: (msg: CdpParams) => void = () => {};
  #readySeen = false;

  #readChannel(): void {
    const reader = new FrameReader((msg: unknown) => {
      if (!isRecord(msg) || msg.kind !== "reply" || msg.nonce !== this.#nonce) return null;
      const op = this.#pending.get(Number(msg.id))?.op;
      const size = msg.binary;
      return op !== undefined && BINARY_REPLY_OPS.has(op) && typeof size === "number" ? size : null;
    });
    this.#channel.on("data", (chunk: Buffer) => {
      for (const { msg, dropped, binary } of reader.push(chunk)) {
        if (dropped !== undefined) {
          console.error(`${LOG_PREFIX} dropped an fd 3 line of ${dropped} bytes: over the line limit`);
        } else if (msg === undefined) {
          console.error(`${LOG_PREFIX} dropped an fd 3 line that is not JSON`);
        } else if (isStreamMessage(msg) || isLateMessage(msg) || isTargetMessage(msg)) {
          // BUNK-027: only the runtime knows the nonce; a cell's own write to fd 3 doesn't carry it.
          if ((msg as { nonce?: unknown }).nonce !== this.#nonce) {
            console.error(`${LOG_PREFIX} dropped an unauthenticated fd 3 frame: ${JSON.stringify(msg).slice(0, LOG_FRAME_MAX_CHARS)}`);
          } else if (isStreamMessage(msg)) {
            this.#deliverStream(msg);
          } else if (isLateMessage(msg)) {
            this.#deliverLate(msg);
          } else {
            this.#deliver(msg);
          }
        } else if (isRecord(msg) && (msg.kind === CKPT_START_KIND || msg.kind === CALL_KIND)) {
          // BUNK-027: authenticated like the other unsolicited frames; handled at once, never gated.
          if (msg.nonce !== this.#nonce) {
            console.error(`${LOG_PREFIX} dropped an unauthenticated fd 3 frame: ${JSON.stringify(msg).slice(0, LOG_FRAME_MAX_CHARS)}`);
          } else if (msg.kind === CKPT_START_KIND) {
            const id = Number(msg.id);
            const markStarted = () => {
              if (this.#ckpt !== null && this.#ckpt.id === id) {
                this.#ckpt.started = true;
                this.#hooks?.trace?.("checkpoint-started");
              }
            };
            const deferred = this.#hooks?.deferCkptStart;
            if (deferred === undefined) markStarted();
            else void deferred.then(markStarted);
          } else {
            this.#answerCall(msg);
          }
        } else if (isRecord(msg) && msg.kind === "reply") {
          // BUNK-027: the runtime knows the nonce from hello on; a cell's forged reply does not carry it.
          if (msg.nonce !== this.#nonce) {
            console.error(`${LOG_PREFIX} dropped an unauthenticated fd 3 frame: ${JSON.stringify(msg).slice(0, LOG_FRAME_MAX_CHARS)}`);
          } else this.#settle(binary === null || binary === undefined ? msg : { ...msg, binary });
        } else if (isRecord(msg) && msg.kind === "ready") {
          // BUNK-027: ready comes before hello, so it can't carry the nonce; only the first one counts.
          if (this.#readySeen) console.error(`${LOG_PREFIX} dropped a repeated fd 3 ready frame`);
          else {
            this.#readySeen = true;
            this.#onReady(msg);
          }
        }
      }
    });
    // A closed pipe is reported through the child's exit.
    this.#channel.on("error", () => {});
  }

  #settle(reply: CdpParams): void {
    const id = Number(reply.id);
    const pending = this.#pending.get(id);
    if (!pending) return; // abandoned
    this.#pending.delete(id);
    this.#interruptibleIds.delete(id);
    if (this.#ckpt?.id === id) clearTimeout(this.#ckpt.escalation);
    if (typeof reply.failure === "string") pending.reject(new Error(reply.failure));
    else pending.resolve(reply);
  }

  /** BUNK-023: SIGKILL (or `signal`) to bun's process group; a group that is already gone is fine. */
  #killGroup(signal: NodeJS.Signals = "SIGKILL"): void {
    const pid = this.#child.pid;
    if (pid === undefined || this.#groupReaped) return;
    try {
      if (process.platform === "win32") this.#child.kill(signal);
      else process.kill(-pid, signal);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ESRCH") console.error(`${LOG_PREFIX} could not signal bun's process group: ${String(err)}`);
    }
  }

  /** Waits for `work`, but not past EXIT_DRAIN_MAX_MS: an escaped daemon can hold a pipe open. */
  async #capped(work: Promise<unknown>, what: string): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const cap = new Promise<"cap">((resolve) => (timer = setTimeout(() => resolve("cap"), EXIT_DRAIN_MAX_MS)));
    try {
      const outcome = await Promise.race([work.then(() => "done" as const), cap]);
      if (outcome === "cap") console.error(`${LOG_PREFIX} gave up waiting ${EXIT_DRAIN_MAX_MS} ms for ${what} after bun exited`);
    } catch (err) {
      console.error(`${LOG_PREFIX} ${what} failed after bun exited: ${String(err)}`);
    } finally {
      clearTimeout(timer);
    }
  }

  // BUNK-018, BUNK-022, BUNK-023: drain what bun wrote, release the gates, then report the exit.
  async #exited(code: number | null, signal: string | null): Promise<void> {
    this.#exitedOnce = true;
    const reason = this.#stopReason;
    const note = this.#stopNote;
    // BUNK-041: synchronous, so the next launch cannot read a checkpoint of this runtime. A kill the kernel made for
    // an interrupt (BUNK-039, BUNK-042) is the user's stop, not the restored state's fault, and does not count.
    if (this.#restoredFrom !== undefined && !this.#cellCompleted && this.#cells === 0 && reason !== "interrupt") {
      this.#store?.markUnrestorable(this.#restoredFrom, DIED_AFTER_RESTORE_REASON);
      this.#store?.markRuntimeUnrestorable(this.#storeRuntime, DIED_AFTER_RESTORE_REASON);
    }
    this.#exitError = new RuntimeExited("bun", code, signal);
    this.#killGroup();
    this.#groupReaped = true;
    await this.#capped(this.#ended, "bun's pipes to end");
    const stdoutClosed = this.#stdout.close();
    const stderrClosed = this.#stderr.close();
    this.#gates.openAll();
    await this.#capped(Promise.all([this.#messages, stdoutClosed, stderrClosed]), "bun's output to drain");
    this.#events.exit(code, note, reason, signal);
    this.#abandonPending(this.#exitRejection());
    this.#finishExit();
  }

  /** BUNK-018, BUNK-039: how a request ends when bun is gone; one mapping for every op. */
  #exitRejection(): Error {
    if (this.#stopReason === "interrupt") return new Interrupted("interrupted: bun was stopped");
    return this.#exitError ?? new Abandoned("the bun session is closed");
  }

  #abandonPending(err: Error): void {
    for (const pending of this.#pending.values()) pending.reject(err);
    this.#pending.clear();
    this.#interruptibleIds.clear();
  }

  /** Messages handled by `deliver` that threw; each one was logged and skipped. */
  get deliveryFaults(): number {
    return this.#deliveryFaults;
  }

  /** One failing delivery must not poison the chain: later output still flows, and the barrier's gate still opens. */
  #chain(what: string, deliver: () => Promise<void>, barrier: number): void {
    this.#messages = this.#messages.then(async () => {
      try {
        await deliver();
      } catch (err) {
        this.#deliveryFaults++;
        console.error(`${LOG_PREFIX} delivering ${what} failed; continuing: ${String(err)}`);
      }
      this.#gates.open(barrier);
    });
  }

  // Binding messages wait until both pipes have caught up to their marker,
  // and are delivered strictly in order (as in Target).
  #deliver(msg: TargetMessage): void {
    this.#chain("binding message", async () => {
      await Promise.all([this.#stdout.waitFor(msg.barrier), this.#stderr.waitFor(msg.barrier)]);
      this.#events.message(msg);
    }, msg.barrier);
  }

  // BUNK-026: output a cell wrote after it finished, or while another cell ran.
  #deliverLate(msg: LateMessage): void {
    this.#chain("late output", async () => {
      await Promise.all([this.#stdout.waitFor(msg.barrier), this.#stderr.waitFor(msg.barrier)]);
      this.#events.late?.(msg.cell, msg.name, msg.text);
    }, msg.barrier);
  }

  // BUNK-025: JS output arrives as an fd 3 message, ordered against the pipes by its barrier.
  #deliverStream(msg: StreamMessage): void {
    this.#chain("stream output", async () => {
      await Promise.all([this.#stdout.waitFor(msg.barrier), this.#stderr.waitFor(msg.barrier)]);
      this.#events.stream(msg.name, msg.text, msg.owned === true);
    }, msg.barrier);
  }

  #request(op: string, params: CdpParams = {}, interruptible = false, binary?: Buffer): Promise<CdpParams> {
    // Bun is gone; a write to its channel would never be answered.
    if (this.#exitedOnce) return Promise.reject(this.#exitRejection());
    const id = ++this.#nextId;
    return new Promise((resolve, reject) => {
      this.#pending.set(id, { op, resolve, reject });
      if (interruptible) this.#interruptibleIds.add(id);
      if (binary === undefined) this.#channel.write(JSON.stringify({ id, op, ...params }) + "\n");
      else this.#channel.write(encodeFrame({ id, op, ...params, binary: binary.length }, binary));
      if (TRACED_OPS.has(op)) this.#hooks?.trace?.(`${op}-sent`);
    });
  }

  /** A request that interrupt() may cut short. */
  async #interruptible(op: string, params: CdpParams, what: string): Promise<CdpParams> {
    const interrupts = this.#interrupts;
    try {
      return await this.#request(op, params, true);
    } catch (err) {
      // BUNK-018: an exit the interrupt didn't cause is the runtime's, however many interrupts came first.
      if (err instanceof RuntimeExited && this.#stopReason !== "interrupt") throw err;
      if (err instanceof Abandoned || this.#interrupts !== interrupts) throw new Interrupted(`${what} interrupted`);
      throw err;
    }
  }

  readonly holdsLateOutput = true;
  /** BUNK-039: an interrupt with no cell running still stops a busy runtime. */
  readonly interruptsWhenIdle = true;

  async evaluate(script: string, context?: CellContext): Promise<EvaluateResult> {
    // BUNK-037: before the cell can start any child.
    const interruptsBefore = this.#interrupts;
    await this.#descendantSnapshot;
    // BUNK-038: an interrupt that arrived during that wait found no cell to stop; it is this cell's.
    if (this.#interrupts !== interruptsBefore) throw new Interrupted("Execution interrupted");
    this.#cells++;
    this.#evaluations++;
    this.#runningCell = context?.cell;
    if (context !== undefined) this.#lastEvaluate = context.executionCount;
    try {
      const params = { code: script, cell: context?.cell, executionCount: context?.executionCount };
      return asEvaluateResult(await this.#interruptible("eval", params, "Execution"));
    } catch (err) {
      // BUNK-019: the cell that was running when the runtime died is recorded as died.
      const killedForInterrupt = err instanceof Interrupted && this.#stopReason === "interrupt" && this.#exitedOnce;
      if ((err instanceof RuntimeExited || killedForInterrupt) && context?.executionCount != null) {
        this.#store?.setStatus(context.executionCount, CellStatus.Died);
      }
      throw err;
    } finally {
      this.#cells--;
      if (this.#cells === 0) {
        this.#runningCell = undefined;
        if (!this.#exitedOnce) this.#snapshotDescendants();
      }
    }
  }

  /**
   * There's no terminateExecution, but a cell that's waiting on a promise
   * leaves the event loop free: the target answers a ping, and the cell is
   * abandoned with the session intact, like terminateExecution on an idle
   * isolate (its pending work still runs, and jupyter.signal tells it to
   * stop: #418). A busy cell can't be reached, so
   * the process is stopped and restarts on the next cell, losing its state.
   */
  async interrupt(): Promise<void> {
    if (this.#exitedOnce) return;
    this.#interrupts++;
    // BUNK-042: once the runtime has begun a checkpoint, the first interrupt waits for it.
    if (this.#interruptStartedCheckpoint()) return;
    this.#hooks?.trace?.("interrupt-begun");
    // Before abandoning the cell's request, which ends the count.
    const cellRunning = this.#cells > 0;
    // A cell evaluated without a seq is named by `true`: whichever cell runs.
    const cellSeq = cellRunning ? this.#runningCell ?? true : null;
    const running = [...this.#interruptibleIds];
    // BUNK-039: the ping race starts first, so a slow descendant lookup can't delay the busy kill.
    const pingRace = Promise.race([
      this.#request("ping").then(() => true, () => false),
      new Promise<boolean>((resolve) => setTimeout(() => resolve(false), this.#graceMs)),
    ]);
    // BUNK-037: concurrently, so a child that is the cell's only work stops too.
    const evaluation = this.#evaluations;
    const sameCellRunning = () => this.#cells > 0 && this.#evaluations === evaluation;
    const descendants = cellRunning ? this.#interruptDescendants(sameCellRunning) : Promise.resolve();
    const [answered] = await Promise.all([pingRace, descendants]);
    if (this.#exitedOnce) return;
    if (answered) {
      // Only the cell or comm handler: a barrier or broadcast request in
      // flight would otherwise fail as a KernelError (#135).
      for (const id of running) {
        this.#pending.get(id)?.reject(new Abandoned("interrupted"));
        this.#pending.delete(id);
        this.#interruptibleIds.delete(id);
      }
      // After the cell is abandoned, so its reply can't end it first
      // (#418). Not awaited: requests are answered in order, and an abort
      // listener that never returns mustn't hold up the interrupt.
      void this.#request("abort", { cell: cellSeq }).catch(() => {});
      return;
    }
    // BUNK-039: busy past the grace period.
    this.#hooks?.trace?.("ping-timed-out");
    // BUNK-042: ckptStart may have been read while the ping was out.
    if (this.#interruptStartedCheckpoint()) return;
    this.#stopBusy();
  }

  /** BUNK-042: true when the runtime has started a checkpoint, which the first interrupt waits for. */
  #interruptStartedCheckpoint(): boolean {
    const ckpt = this.#ckpt;
    if (ckpt === null || !ckpt.started) return false;
    if (ckpt.interrupted) this.#stopBusy();
    else {
      ckpt.interrupted = true;
      ckpt.escalation = setTimeout(() => this.#stopBusy(), this.#graceMs);
    }
    return true;
  }

  /** BUNK-039, BUNK-042: stops a runtime that can't be interrupted in place; it restarts on the next cell. */
  #stopBusy(): void {
    if (this.#exitedOnce) return;
    this.#stopNote = RESTART_NOTE;
    this.#stopReason = "interrupt";
    this.#killGroup();
  }

  /** BUNK-037: SIGINT to what bun started since the cell began (the snapshot excluded), never bun itself or an earlier cell's children. */
  async #interruptDescendants(sameCellRunning: () => boolean): Promise<void> {
    const pid = this.#child.pid;
    if (pid === undefined) return;
    const snapshot = (await this.#descendantSnapshot) ?? undefined;
    if (snapshot === undefined) console.error(`${LOG_PREFIX} no descendant snapshot from before the cell; not signalling any descendant of bun`);
    let pids: number[];
    try {
      pids = interruptTargets(await descendantPids(pid, { command: this.#psCommand, timeoutMs: this.#psTimeoutMs }), snapshot);
    } catch (err) {
      console.error(`${LOG_PREFIX} could not list bun's descendants to interrupt them: ${String(err)}`);
      return;
    }
    // The lookup can take seconds: by now the cell may be over and the next one's subprocess a descendant.
    if (!sameCellRunning()) {
      console.error(`${LOG_PREFIX} the interrupted cell ended before bun's descendants were listed; not signalling them`);
      return;
    }
    for (const descendant of pids) {
      try {
        process.kill(descendant, "SIGINT");
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ESRCH") console.error(`${LOG_PREFIX} could not interrupt process ${descendant}: ${String(err)}`);
      }
    }
  }

  // --- checkpoints (BUNK-001..016, 042) ---------------------------------------

  /** BUNK-001, BUNK-004: the pre-cell checkpoint is stored before this resolves, so before the cell's code is sent. */
  async beforeCell(cell: CellInfo): Promise<CellNotice[]> {
    const store = this.#store;
    if (store === undefined) return [];
    try {
      await this.#takeCheckpoint(CheckpointPhase.Pre, cell.executionCount);
      return [];
    } catch (err) {
      if (err instanceof RuntimeExited) store.setStatus(cell.executionCount, CellStatus.Died);
      if (err instanceof Interrupted || err instanceof RuntimeExited) throw err;
      const message = err instanceof Error ? err.message : String(err);
      console.error(`${LOG_PREFIX} no checkpoint before cell [${cell.executionCount}]: ${message}`);
      return [{ text: `${LOG_PREFIX} no checkpoint before cell [${cell.executionCount}]: ${message}` }];
    }
  }

  /** BUNK-002, BUNK-010, BUNK-011: records the cell's status, takes the post-cell checkpoint, explains a failure. */
  async afterCell(cell: CellInfo, status: "ok" | "error"): Promise<CellNotice[]> {
    const store = this.#store;
    if (store === undefined) return [];
    this.#cellCompleted = true;
    store.setStatus(cell.executionCount, status as CellStatusName);
    try {
      await this.#takeCheckpoint(CheckpointPhase.Post, cell.executionCount);
    } catch (err) {
      if (err instanceof Interrupted || err instanceof RuntimeExited) throw err;
      console.error(`${LOG_PREFIX} no checkpoint after cell [${cell.executionCount}]: ${err instanceof Error ? err.message : String(err)}`);
    }
    return status === "error" ? [this.#failureNotice(store, cell.executionCount)] : [];
  }

  /** BUNK-011: what a failed cell changed, from its post-cell checkpoint against its pre-cell one. */
  #failureNotice(store: CheckpointStore, count: number): CellNotice {
    const pre = store.pre(count);
    const post = store.post(count);
    const restore = `Run \`${ROLLBACK_CALL}\` to restore the bindings from before cell [${count}] (the outside world is not rolled back).`;
    if (pre === undefined) {
      return {
        text: `${LOG_PREFIX} cell [${count}] failed; there is no checkpoint from before it, so \`${ROLLBACK_CALL}\` cannot restore it.`,
        metadata: { cdp_kernel: { checkpoint: { count, available: false } } },
      };
    }
    if (post === undefined) {
      return {
        text: `${LOG_PREFIX} cell [${count}] failed; its bindings could not be compared with the checkpoint from before it.\n${restore}`,
        metadata: { cdp_kernel: { checkpoint: { count, compared: false, rollback: ROLLBACK_CALL } } },
      };
    }
    const added: string[] = [];
    const changed: string[] = [];
    const removed: string[] = [];
    for (const [name, binding] of post.bindings) {
      const before = pre.bindings.get(name);
      if (before === undefined) added.push(name);
      else if (bindingDiffers(before, binding)) changed.push(name);
    }
    for (const name of pre.bindings.keys()) if (!post.bindings.has(name)) removed.push(name);
    const parts: string[] = [];
    if (added.length > 0) parts.push(`Added: ${added.join(", ")}.`);
    if (changed.length > 0) parts.push(`Changed since before it ran: ${changed.join(", ")}.`);
    if (removed.length > 0) parts.push(`Removed: ${removed.join(", ")}.`);
    if (parts.length === 0) parts.push("No bindings differ from before it ran.");
    return {
      text: `${LOG_PREFIX} cell [${count}] failed. ${parts.join(" ")}\n${restore}`,
      metadata: { cdp_kernel: { checkpoint: { count, added, changed, removed, rollback: ROLLBACK_CALL } } },
    };
  }

  /**
   * Asks the runtime for a checkpoint and stores it. Resolves with it, or
   * null when an interrupt during a post-cell checkpoint made it "not taken"
   * (BUNK-042). Rejects with Interrupted or RuntimeExited when the runtime was stopped.
   */
  async #takeCheckpoint(phase: CheckpointPhaseName, count: number, options: { replace?: boolean } = {}): Promise<Checkpoint | null> {
    const replace = options.replace === true;
    const store = this.#store!;
    if (this.#hooks?.checkpointFails === phase) throw new Error(`injected ${phase}-cell checkpoint failure`);
    const ckpt = store.nextId();
    const base = store.newestFrom(this.#storeRuntime)?.id ?? null;
    // BUNK-012: a replacement is no cell's checkpoint: it leaves #lastEvaluate for the post-cell one, and an
    // interrupt during it is an ordinary cell interrupt, not the BUNK-042 wait.
    const ranBetween = replace ? count : this.#lastEvaluate;
    if (!replace) this.#lastEvaluate = null;
    const flight: CheckpointInFlight = { id: this.#nextId + 1, started: false, interrupted: false };
    if (!replace) this.#ckpt = flight;
    let reply: CdpParams;
    const testHook = replace ? undefined : this.#takeRuntimeHook(phase, count);
    try {
      reply = await this.#request("checkpoint", {
        ...(testHook === undefined ? {} : { testHook }),
        ckpt,
        base,
        phase,
        count,
        keep: store.keptIds(),
        limits: { binding: CHECKPOINT_BINDING_MAX_BYTES, single: CHECKPOINT_SINGLE_MAX_BYTES },
      });
    } catch (err) {
      // The stop an interrupt caused is the interrupt's, not a failure of the request.
      if (err instanceof Abandoned || err instanceof Interrupted) throw new Interrupted("checkpoint interrupted");
      throw err;
    } finally {
      clearTimeout(flight.escalation);
      if (this.#ckpt === flight) this.#ckpt = null;
    }
    if (phase === CheckpointPhase.Post && flight.interrupted) return null;
    const { checkpoint, blobs } = this.#parseCheckpoint(reply, ckpt, phase, count);
    if (replace) store.replacePre(count, checkpoint, blobs, ranBetween);
    else store.add(checkpoint, blobs, ranBetween);
    this.#hooks?.trace?.("checkpoint-stored");
    return checkpoint;
  }

  /** Tests only: the one-shot runtimeCheckpoint hook, as the runtime's `testHook`, if this request is its target. */
  #takeRuntimeHook(phase: CheckpointPhaseName, count: number): CdpParams | undefined {
    const hook = this.#hooks?.runtimeCheckpoint;
    if (hook === undefined || hook.phase !== phase || (hook.count !== undefined && hook.count !== count)) return undefined;
    // Spent for every later runtime too: the hooks object outlives this target.
    this.#hooks!.runtimeCheckpoint = undefined;
    return hook.exit === true ? { exit: true } : { hold: hook.hold, spin: hook.spin };
  }

  /** BUNK-019, BUNK-020: sends the copies of `source` (refs stay lost) and returns what the runtime restored. */
  async #restoreFrom(
    source: Checkpoint,
    timeoutMs: number,
    testHook: BunTestHooks["restore"],
  ): Promise<{ restored: string[]; lost: string[]; refs: string[] }> {
    const { copies, refs, bytes } = packCheckpoint(this.#store!, source);
    const request = this.#request("restore", {
      ckpt: source.id,
      copies,
      refs: [],
      skip: [],
      ...(testHook === undefined ? {} : { testHook }),
    }, false, bytes);
    const reply = await withDeadline(request, "the restore", timeoutMs);
    const names = (value: unknown): string[] => (Array.isArray(value) ? value.filter((n): n is string => typeof n === "string") : []);
    const lost = Array.isArray(reply.lost) ? reply.lost.flatMap((l) => (isRecord(l) && typeof l.name === "string" ? [l.name] : [])) : [];
    return { restored: names(reply.restored), lost, refs };
  }

  #parseCheckpoint(
    reply: CdpParams,
    id: number,
    phase: CheckpointPhaseName,
    count: number,
  ): { checkpoint: Checkpoint; blobs: Map<string, Buffer> } {
    const store = this.#store!;
    const binary = Buffer.isBuffer(reply.binary) ? reply.binary : Buffer.alloc(0);
    if (!Array.isArray(reply.bindings)) throw new Error("the checkpoint reply has no bindings");
    const bindings = new Map<string, Binding>();
    const blobs = new Map<string, Buffer>();
    for (const raw of reply.bindings as unknown[]) {
      if (!isRecord(raw) || typeof raw.name !== "string") throw new Error("the checkpoint reply has a malformed binding");
      const bytes = typeof raw.bytes === "number" ? raw.bytes : 0;
      if (raw.kind === BindingKind.Copy) {
        const hash = raw.hash;
        if (typeof hash !== "string") throw new Error(`binding ${raw.name} has no hash`);
        if (Array.isArray(raw.blob)) {
          const [offset, length] = raw.blob.map(Number);
          if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(length) || offset < 0 || length < 0 || offset + length > binary.length) {
            throw new Error(`binding ${raw.name} has a blob outside the reply`);
          }
          // A copy, so the blob doesn't pin the whole reply.
          blobs.set(hash, Buffer.from(binary.subarray(offset, offset + length)));
        } else if (store.blob(hash) === undefined) {
          throw new Error(`binding ${raw.name} reuses a blob the host does not hold`);
        }
        bindings.set(raw.name, { kind: BindingKind.Copy, hash, bytes, lastAssignedBy: null });
      } else if (raw.kind === BindingKind.Ref) {
        bindings.set(raw.name, {
          kind: BindingKind.Ref,
          bytes: 0,
          reason: typeof raw.reason === "string" ? raw.reason : undefined,
          changed: raw.changed !== false,
          lastAssignedBy: null,
        });
      } else throw new Error(`binding ${raw.name} has an unknown kind`);
    }
    return { checkpoint: { id, count, phase, runtime: this.#storeRuntime, bindings }, blobs };
  }

  /** Answers a runtime's `call` frame (rollback or list) with a callReply; never reaches kernel-core. */
  #answerCall(msg: CdpParams): void {
    if (this.#exitedOnce) return;
    const call = Number(msg.call);
    const refuse = (message: string) => this.#channel.write(encodeFrame({ op: CALL_REPLY_OP, call, ok: false, message }));
    const store = this.#store;
    if (store === undefined) return void refuse(CHECKPOINTS_OFF_MESSAGE);
    if (msg.op === "list") {
      return void this.#channel.write(encodeFrame({ op: CALL_REPLY_OP, call, ok: true, payload: { checkpoints: store.list() } }));
    }
    if (msg.op === CALL_REBASE_OP) return void this.#answerRebase(call, msg, refuse);
    if (msg.op !== "rollback") return void refuse(`unknown call ${String(msg.op)}`);
    const to = typeof msg.to === "number" ? msg.to : null;
    const target = to === null ? store.latestFailedPre() : store.pre(to);
    if (target === undefined) {
      if (to === null) {
        const latest = store.latestFailedCount();
        const keptFailed = store.failedCountsWithPre();
        if (latest === undefined || keptFailed.length === 0) return void refuse(NO_FAILED_CELL_MESSAGE);
        return void refuse(noCheckpointForLatestFailedMessage(latest, keptFailed));
      }
      const kept = store.keptPreCounts();
      return void refuse(`no checkpoint before cell [${to}]; kept: ${kept.length === 0 ? "none" : `pre-cell checkpoints of cells ${kept.map((c) => `[${c}]`).join(", ")}`}`);
    }
    if (target.unrestorable !== undefined) return void refuse(`the checkpoint before cell [${target.count}] cannot be restored: ${target.unrestorable}`);
    let packed: PackedCheckpoint;
    try {
      packed = packCheckpoint(store, target);
    } catch (err) {
      return void refuse(err instanceof Error ? err.message : String(err));
    }
    const { copies, refs, bytes } = packed;
    // BUNK-012: a live reference died with the runtime that took the checkpoint.
    const earlierRuntime = target.runtime !== this.#storeRuntime;
    this.#channel.write(encodeFrame({
      op: CALL_REPLY_OP,
      call,
      ok: true,
      payload: { ckpt: target.id, count: target.count, copies, refs: earlierRuntime ? [] : refs, ...(earlierRuntime ? { gone: refs } : {}) },
      binary: bytes.length,
    }, bytes));
  }

  /** BUNK-012: replaces the pre-cell checkpoint of the running cell `msg.count` with one of the restored bindings. */
  #answerRebase(call: number, msg: CdpParams, refuse: (message: string) => void): void {
    if (this.#cells === 0) return void refuse(REBASE_OUTSIDE_CELL_MESSAGE);
    const count = Number(msg.count);
    if (!Number.isInteger(count)) return void refuse("rebase: `count` must be an execution count");
    this.#takeCheckpoint(CheckpointPhase.Pre, count, { replace: true }).then(
      () => {
        if (!this.#exitedOnce) this.#channel.write(encodeFrame({ op: CALL_REPLY_OP, call, ok: true, payload: {} }));
      },
      (err) => {
        if (!this.#exitedOnce) refuse(err instanceof Error ? err.message : String(err));
      },
    );
  }

  async flush(): Promise<void> {
    const { value } = await this.#request("barrier");
    const barrier = Number(value);
    await Promise.all([this.#stdout.waitFor(barrier), this.#stderr.waitFor(barrier)]);
    await this.#messages;
  }

  async broadcastResult(executionCount: number, result: RemoteObject): Promise<void | { error: ResultError }> {
    if (result.objectId === undefined) return;
    const reply = await this.#request("broadcast", { count: executionCount, handle: result.objectId, reportError: false });
    if (!isRecord(reply.error)) return;
    const { ename, evalue, traceback } = reply.error;
    return {
      error: {
        ename: String(ename),
        evalue: String(evalue),
        traceback: Array.isArray(traceback) ? traceback.map(String) : [],
      },
    };
  }

  async dispatchComm(
    msgType: string,
    content: CdpParams,
    metadata: CdpParams,
    buffers: Uint8Array[],
  ): Promise<{ handled: boolean } | { error: { name: string; message: string; stack: string } }> {
    const reply = await this.#interruptible("comm", {
      msgType,
      content,
      metadata,
      buffers: buffers.map((b) => Buffer.from(b).toString("base64")),
      ownSignal: this.#cells === 0,
    }, "Comm handler");
    if (isRecord(reply.error)) {
      const { name, message, stack } = reply.error;
      return { error: { name: String(name), message: String(message), stack: String(stack) } };
    }
    return { handled: reply.handled === true };
  }

  async format(value: RemoteObject): Promise<CdpParams> {
    const reply = await this.#request("format", { handle: value.objectId });
    return parseBundle(reply.value);
  }

  async describeError(exception: RemoteObject): Promise<{ name: string; message: string; stack: string }> {
    if (exception.objectId === undefined) return { name: "Error", message: exception.description ?? "", stack: "" };
    const { value } = await this.#request("describe", { handle: exception.objectId });
    return JSON.parse(typeof value === "string" ? value : '{"name":"Error","message":"","stack":""}');
  }

  async propertyNames(expression: string): Promise<string[]> {
    const reply = await this.#request("props", { expr: expression }).catch(() => null);
    return Array.isArray(reply?.names) ? reply.names.filter((n): n is string => typeof n === "string") : [];
  }

  /** Resolved by property descriptor in the target, so nothing runs (#10). */
  async inspect(path: string, detail: number): Promise<string | null> {
    const reply = await this.#request("inspect", { path, detail }).catch(() => null);
    return typeof reply?.text === "string" ? reply.text : null;
  }

  /** None: top-level declarations here are properties of globalThis. */
  lexicalNames(): Promise<string[]> {
    return Promise.resolve([]);
  }

  replyInput(value: string | null, interrupted = false): void {
    // `cell`: an interrupted prompt aborts a cell's jupyter.signal only if one runs (#421).
    this.#writeStdin(JSON.stringify({ value, interrupted, cell: this.#cells > 0 }) + "\n");
  }

  // BUNK-036: a reply to a stdin that is gone is discarded.
  #writeStdin(text: string): void {
    const stdin = this.#child.stdin;
    if (!stdin || !stdin.writable || stdin.destroyed) return;
    stdin.write(text);
  }

  async diagnose(): Promise<CdpParams> {
    return {
      stdinErrors: this.#stdinErrors,
      pending: [...this.#pending.values()].map((p) => p.op),
      stdout: this.#stdout.state(),
      stderr: this.#stderr.state(),
    };
  }

  /** The bun process's resident memory and CPU time, from the OS (#410). */
  async usage(): Promise<TargetUsage> {
    const pid = this.#child.pid;
    return { startedAt: this.#startedAt, ...(pid === undefined ? {} : await processUsage(pid)) };
  }

  kill(): void {
    this.#killGroup();
    this.#child.kill("SIGKILL");
  }
}

interface PackedCheckpoint {
  copies: { name: string; blob: [number, number] }[];
  refs: string[];
  bytes: Buffer;
}

/** The copies of `cp` laid out in one buffer (identical blobs once), and the names that only have references. */
function packCheckpoint(store: CheckpointStore, cp: Checkpoint): PackedCheckpoint {
  const copies: PackedCheckpoint["copies"] = [];
  const refs: string[] = [];
  const parts: Buffer[] = [];
  const placed = new Map<string, [number, number]>();
  let offset = 0;
  for (const [name, binding] of cp.bindings) {
    if (binding.kind === BindingKind.Ref) {
      refs.push(name);
      continue;
    }
    let at = placed.get(binding.hash!);
    if (at === undefined) {
      const blob = store.blob(binding.hash!);
      if (blob === undefined) throw new Error(`the copy of ${name} is no longer held`);
      at = [offset, blob.length];
      placed.set(binding.hash!, at);
      parts.push(blob);
      offset += blob.length;
    }
    copies.push({ name, blob: at });
  }
  return { copies, refs, bytes: Buffer.concat(parts) };
}

/** `work`, or a rejection once `ms` pass without a reply: the caller stops the runtime. */
async function withDeadline<T>(work: Promise<T>, what: string, ms: number): Promise<T> {
  // A rejection after the deadline is the caller's failure already: the runtime is being stopped.
  work.catch(() => {});
  let timer: ReturnType<typeof setTimeout> | undefined;
  const stalled = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} did not reply within ${ms} ms`)), ms);
  });
  try {
    return await Promise.race([work, stalled]);
  } finally {
    clearTimeout(timer);
  }
}

/** BUNK-041: forwards output but swallows the exit of a runtime that is only being restored. */
function restoreSink(events: TargetEvents): TargetEvents {
  return {
    stream: (name, text, owned) => events.stream(name, text, owned),
    message: (msg) => events.message(msg),
    late: (cell, name, text) => events.late?.(cell, name, text),
    exit: () => {},
  };
}

/** BUNK-011: whether a binding in a post-cell checkpoint differs from the same name in the pre-cell one. */
function bindingDiffers(before: Binding, after: Binding): boolean {
  if (before.kind !== after.kind) return true;
  if (after.kind === BindingKind.Copy) return before.hash !== after.hash;
  return after.changed === true;
}
