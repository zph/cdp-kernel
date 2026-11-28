// The kernel process: KernelCore (src/kernel-core.ts) on the connection
// file's ZeroMQ ports, with a target runtime launched as a child process,
// the language service in a worker thread, and the visual debugger.

import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import process from "node:process";
import { type RuntimeName, Target } from "./target.ts";
import { type BunCompatOptions, BunTarget } from "./bun-target.ts";
import { CheckpointStore } from "./checkpoints.ts";
import { Debugger } from "./debugger.ts";
import { WorkerdTarget } from "./workerd-target.ts";
import { launchCelld } from "./celld-target.ts";
import type { TypeStripper, TypeStripperName } from "./transform.ts";
import { DENO_CONFIG_REJECTION, DENO_CONFIG_STATE, type DenoProject, denoConfigStatus } from "./deno-config.ts";
import { LanguageService, type WorkerOptions } from "./language-service.ts";
import { findTypeScript } from "./typescript-package.ts";
import { findWranglerConfig } from "./workers-project.ts";
import { cacheRoot, VERSION } from "./package.ts";
import { watchParent } from "./parent.ts";
import { KernelCore } from "./kernel-core.ts";
import { ZmqChannels } from "./zmq-channels.ts";
import { UsageMeter } from "./usage.ts";
import { crashReporter, reportUncaught } from "./crash-reports.ts";

export interface ConnectionInfo {
  ip: string;
  key: string;
  transport: string;
  signature_scheme: string;
  shell_port: number;
  control_port: number;
  stdin_port: number;
  iopub_port: number;
  hb_port: number;
}

/** Larger files get no source lines in a traceback. */
const MAX_SOURCE_BYTES = 1 << 20;

/** A traceback frame's file, read from disk when it is a local one (#322). */
function readSource(file: string): string | undefined {
  try {
    const path = file.startsWith("file:") ? fileURLToPath(file) : file;
    if (!path.startsWith("/") && !/^[A-Za-z]:[\\/]/.test(path)) return undefined;
    if (statSync(path).size > MAX_SOURCE_BYTES) return undefined;
    return readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
}

/** Where the target loads the kernel's runtime/*.mjs from: in place, or a cached copy (src/package.ts). */
function kernelFiles(): string[] {
  const runtime = new URL("../runtime/", import.meta.url);
  const files = [runtime.href, join(cacheRoot(), "runtime")];
  if (runtime.protocol === "file:") files.push(fileURLToPath(runtime));
  return files;
}

export function parseConnectionInfo(json: string): ConnectionInfo {
  const raw: unknown = JSON.parse(json);
  if (typeof raw !== "object" || raw === null) throw new Error("connection file is not an object");
  const info = raw as Partial<ConnectionInfo>;
  for (const port of ["shell_port", "control_port", "stdin_port", "iopub_port", "hb_port"] as const) {
    if (typeof info[port] !== "number") throw new Error(`connection file: missing ${port}`);
  }
  for (const field of ["ip", "key"] as const) {
    if (info[field] !== undefined && typeof info[field] !== "string") throw new Error(`connection file: ${field} is not a string`);
  }
  if (info.transport !== undefined && info.transport !== "tcp") {
    throw new Error(`unsupported transport ${info.transport}; only tcp is implemented`);
  }
  if (info.signature_scheme !== undefined && info.signature_scheme !== "hmac-sha256" && info.key) {
    throw new Error(`unsupported signature scheme ${info.signature_scheme}`);
  }
  return {
    ip: info.ip ?? "127.0.0.1",
    key: info.key ?? "",
    transport: "tcp",
    signature_scheme: "hmac-sha256",
    shell_port: info.shell_port as number,
    control_port: info.control_port as number,
    stdin_port: info.stdin_port as number,
    iopub_port: info.iopub_port as number,
    hb_port: info.hb_port as number,
  };
}

function log(text: string): void {
  process.stderr.write(`[cdp-kernel] ${text}\n`);
}

/** The target Node's major version, for @types/node: the host's, which is usually the same binary. */
function nodeMajor(): string {
  return process.versions.node?.split(".")[0] ?? "*";
}

/**
 * Where the language service gets each target's globals and imports from
 * (#273, #275). A `--deno-compat` Node target gets Node's types only: its
 * `Deno` namespace is partial, and Deno's declarations would promise
 * members it doesn't have; it is declared `any`, so using it isn't a type
 * error (#514).
 */
function languageServiceOptions(
  runtime: RuntimeName,
  notebookDir: string,
  project: DenoProject | null,
  denoCompat: boolean,
): Omit<WorkerOptions, "display"> {
  const base = { notebookDir, npmCache: "npm" as const, deno: null, denoTypes: false, typeFiles: [], typePackages: [] };
  switch (runtime) {
    case "node":
      return { ...base, typePackages: [{ name: "@types/node", range: nodeMajor() }], untypedGlobals: denoCompat ? ["Deno"] : [] };
    case "deno":
      return { ...base, npmCache: null, deno: { config: project?.configPath ?? null }, denoTypes: true };
    case "bun":
      // DENOC-008: the compat `Deno` global is declared `any` for the same reason as Node's (#514).
      return { ...base, npmCache: "bun", typePackages: [{ name: "@types/bun", range: "1" }], untypedGlobals: denoCompat ? ["Deno"] : [] };
    case "workerd":
    case "celld": {
      // A Workers project's own types (`wrangler types`) know its bindings.
      const config = findWranglerConfig(notebookDir);
      const generated = config === null ? null : join(dirname(config), "worker-configuration.d.ts");
      return generated !== null && existsSync(generated)
        ? { ...base, typeFiles: [generated] }
        : { ...base, typePackages: [{ name: "@cloudflare/workers-types", range: "*" }] };
    }
  }
}

/**
 * kernel_info's language_info.version (#340): the TypeScript the language
 * service loaded, else the one it would load (#513), read on each request
 * because a cache install can finish while the kernel runs. Undefined
 * without a language service, or before there's a TypeScript.
 */
export function languageVersion(notebookDir: string, service: LanguageService | null): string | undefined {
  if (service === null) return undefined;
  return service.typescriptVersion ?? findTypeScript(notebookDir)?.version;
}

/**
 * A kernel on its connection file's ports, running cells on a target
 * runtime launched as a child process. The message handling is
 * KernelCore's (src/kernel-core.ts); this is its Node wiring.
 */
/** DENOC-003: why a project config that exists is not used; the Bun compat runtime then fails every remote import. */
export interface ConfigError {
  path: string;
  reason: string;
}

/**
 * The Deno project a Deno target or the Bun compat target runs in (#13). A broken deno.json mustn't stop the kernel:
 * it runs as in a plain directory and says why in the first cell (`warning`). DENOC-003: on the Bun compat target a
 * config that exists but is rejected (unparseable, or in an untrusted directory) is reported as `configError`.
 */
export function denoProjectFor(
  runtime: RuntimeName,
  denoCompat: boolean,
  notebookDir: string,
): { project: DenoProject | null; warning: string | null; configError?: ConfigError } {
  const bunCompat = runtime === "bun" && denoCompat;
  if (runtime !== "deno" && !bunCompat) return { project: null, warning: null };
  const status = denoConfigStatus(notebookDir);
  if (status.state === DENO_CONFIG_STATE.usable) return { project: status.project, warning: null };
  if (status.state === DENO_CONFIG_STATE.none) return { project: null, warning: null };
  const warning =
    status.cause === DENO_CONFIG_REJECTION.unreadable ? `cannot read Deno config ${status.path}: ${status.reason}; running without the project config` : null;
  return { project: null, warning, configError: bunCompat ? { path: status.path, reason: status.reason } : undefined };
}

export class Kernel {
  readonly #core: KernelCore;

  constructor(
    conn: ConnectionInfo,
    runtime: RuntimeName,
    options: {
      denoCompat?: boolean;
      /** Defaults to the process cwd, which Jupyter sets. */
      notebookDir?: string;
      /** What strips cells' types; esbuild by default (#238). */
      typeStrip?: TypeStripperName | TypeStripper;
      /** Typed completion from TypeScript's language service; on by default (#273). */
      languageService?: boolean;
      /** BUNK-008: checkpoints and rollback on the Bun target; on by default. */
      checkpoints?: boolean;
      /** DENOC-022: run a Bun other than the tested one (Bun compat only). */
      allowUntestedBun?: boolean;
      /** N16: a test-only hooks module under the package's test/ (Bun compat only); already checked by main. */
      denoTestHooks?: string;
    } = {},
  ) {
    const notebookDir = options.notebookDir ?? process.cwd();
    const denoCompat = options.denoCompat ?? false;
    const { project, warning, configError } = denoProjectFor(runtime, denoCompat, notebookDir);
    if (warning !== null) log(warning);
    const usage = new UsageMeter();
    // One store per kernel process, Bun only: a restart is a new process (BUNK-009).
    const checkpoints = runtime === "bun" && options.checkpoints !== false ? new CheckpointStore() : undefined;
    // Opt-in reports of the kernel's own faults (#422): null, and nothing
    // installed, unless CDP_KERNEL_CRASH_REPORTS=1.
    const reporter = crashReporter({ target: runtime });
    if (reporter) reportUncaught(reporter);
    const types = options.languageService === false
      ? null
      : new LanguageService(languageServiceOptions(runtime, notebookDir, project, denoCompat), { log });
    this.#core = new KernelCore({
      runtime,
      version: VERSION,
      // The TypeScript the language service uses (#340), once there is one
      // (#513): kernel_info reads it each time, as a cache install can
      // finish while the kernel runs.
      get languageVersion() {
        return languageVersion(notebookDir, types);
      },
      channels: new ZmqChannels(conn, log),
      launchTarget(events) {
        if (runtime === "bun") {
          const compat: BunCompatOptions | undefined = denoCompat
            ? { configPath: project?.configPath ?? null, configError, allowUntestedBun: options.allowUntestedBun, testHooks: options.denoTestHooks }
            : undefined;
          return BunTarget.launch(events, { checkpoints, compat });
        }
        if (runtime === "workerd") return WorkerdTarget.launch(events);
        if (runtime === "celld") return launchCelld(events);
        return Target.launch(runtime, events, { denoCompat, denoConfig: project?.configPath });
      },
      typeStrip: options.typeStrip,
      transform: project?.transform,
      warning,
      types,
      createDebugger: runtime === "node" || runtime === "deno"
        ? (publish, transformOptions) => new Debugger(publish, transformOptions)
        : undefined,
      usage: (target) => usage.reply(target),
      readSource,
      kernelFiles: kernelFiles(),
      discardCheckpoints: checkpoints ? () => checkpoints.clear() : undefined,
      log,
      fault: reporter ? (err, where) => void reporter.report(err, where) : undefined,
      exit: () => process.exit(0),
    });
  }

  async run(): Promise<void> {
    const core = this.#core;
    process.on("SIGINT", () => void core.interrupt());
    // Exiting runs the exit hook that kills the runtime (src/children.ts);
    // these signals' default action would skip it (#218).
    for (const [signal, code] of [["SIGTERM", 143], ["SIGHUP", 129]] as const) {
      process.on(signal, () => {
        core.stopping();
        process.exit(code);
      });
    }
    // A server killed before it could shut the kernel down (#254).
    watchParent(() => {
      log(`parent ${process.env.JPY_PARENT_PID} exited; shutting down`);
      core.stopping();
      process.exit(1);
    });
    // A state dump on stderr, for a kernel that has stopped answering (#237).
    if (process.platform !== "win32") process.on("SIGUSR2", () => void core.logState());
    await core.run();
  }
}
