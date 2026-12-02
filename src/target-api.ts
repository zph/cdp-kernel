// What the kernel needs from a target runtime, and what a target sends
// back: the part of src/target.ts with no Node imports, so the kernel's
// message handling (src/kernel-core.ts) also loads in a browser.

import type { CdpParams, EvaluateResult, RemoteObject } from "./cdp.ts";
import type { DebugChannel } from "./debugger.ts";
import type { CellTransformOptions } from "./transform.ts";

/** Targets driven over CDP. */
export type CdpRuntime = "node" | "deno";
/** Bun, workerd and celld have their own backends: src/bun-target.ts, src/workerd-target.ts, src/celld-target.ts. */
export type RuntimeName = CdpRuntime | "bun" | "workerd" | "celld";

/** Every target: the runtimes a kernelspec names, and the browser's Worker (src/browser/). */
export type TargetRuntime = RuntimeName | "browser";

/** What the kernel needs from a target runtime. */
export interface KernelTarget {
  readonly runtime: TargetRuntime;
  readonly versions: { runtime: string; engine: string };
  /** Shown once, in the first cell: e.g. which project's bindings loaded. */
  readonly notice?: string;
  /** Turns a cell into the script evaluate() takes. */
  transform(code: string, options: CellTransformOptions): string;
  /** Runs a transformed cell. Rejects with Interrupted after interrupt(). */
  /** `context.cell` is the kernel's sequence number for the cell, which late output names (BUNK-026). */
  evaluate(script: string, context?: CellContext): Promise<EvaluateResult>;
  interrupt(): Promise<void>;
  /** Resolves once all output and messages sent so far have been delivered. */
  flush(): Promise<void>;
  /** A result that can't be formatted comes back as `{ error }` instead of an error message (BUNK-033). */
  broadcastResult(executionCount: number, result: RemoteObject): Promise<void | { error: ResultError }>;
  /** Output arriving while no cell runs is late output, held for the next cell (BUNK-026). */
  readonly holdsLateOutput?: boolean;
  /** BUNK-039: interrupt() is forwarded even when no cell runs, as the runtime may be busy with a leftover. */
  readonly interruptsWhenIdle?: boolean;
  /** A value's MIME bundle, as a cell's result would show it: for user_expressions (#340). */
  format(value: RemoteObject): Promise<CdpParams>;
  dispatchComm(
    msgType: string,
    content: CdpParams,
    metadata: CdpParams,
    buffers: Uint8Array[],
  ): Promise<{ handled: boolean } | { error: { name: string; message: string; stack: string } }>;
  describeError(exception: RemoteObject): Promise<{ name: string; message: string; stack: string }>;
  propertyNames(expression: string): Promise<string[]>;
  lexicalNames(): Promise<string[]>;
  /** inspect_request (#10): text describing a dotted path's value, without running anything. */
  inspect(path: string, detail: number): Promise<string | null>;
  /** The Debugger domain, on targets driven over CDP (#18). */
  readonly debug?: DebugChannel;
  /** Answers the target's pending prompt; `interrupted` makes it throw instead (#121). */
  replyInput(value: string | null, interrupted?: boolean): void;
  /** What the host waits on, for a kernel that has stopped answering (#237). */
  diagnose?(): Promise<CdpParams>;
  /** Lets go of the last cell's result and error, once they are shown (#286). */
  releaseResults?(): Promise<void>;
  /** The target process's memory and CPU time, for usage_request (#409). */
  usage?(): Promise<TargetUsage>;
  /** BUNK-001, BUNK-042: takes the pre-cell checkpoint, complete before the cell's code is sent. */
  beforeCell?(cell: CellInfo): Promise<CellNotice[]>;
  /** BUNK-002, BUNK-011, BUNK-042: takes the post-cell checkpoint; for a failed cell, returns the failure notice. */
  afterCell?(cell: CellInfo, status: "ok" | "error"): Promise<CellNotice[]>;
  /** BUNK-019..021, BUNK-041: what this runtime got back from the previous one's checkpoint. */
  readonly restored?: RestoreReport;
  /** BUNK-021: the target restores state after a death, so the kernel tells the user what came back. */
  readonly restoresState?: boolean;
  kill(): void;
}

/** BUNK-021: what a new runtime restored from the newest checkpoint, and what it could not. */
export interface RestoreReport {
  from: { count: number | null; phase: "pre" | "post"; cellStatus: "ok" | "error" | "died" | null } | null;
  restored: string[];
  /** `cell`: the executionCount that last assigned the name; null for a silent request or a timer. */
  lost: { name: string; cell: number | null }[];
  /** BUNK-041: why the restore was abandoned for a clean runtime. */
  failure?: string;
}

/** What a target measured of its own process; a field it can't measure is left out (#409). */
export interface TargetUsage {
  /** Resident memory, in bytes. */
  memory?: number;
  /** CPU time used since it started, in µs. */
  cpuTime?: number;
  /** When it started (ms since the epoch), the start of its first CPU interval. */
  startedAt?: number;
}

/** Messages the bootstrap sends: message records on stdout, or Bun's channel. */
export type TargetMessage =
  | { kind: "iopub"; msg_type: string; content: CdpParams; metadata: CdpParams; buffers: string[]; barrier: number }
  | { kind: "input_request"; prompt: string; password: boolean; barrier: number };

/** A MIME bundle the target sent as JSON text; empty if it isn't one. */
export function parseBundle(text: unknown): CdpParams {
  const bundle = typeof text === "string" ? parseJson(text) : undefined;
  return typeof bundle === "object" && bundle !== null && !Array.isArray(bundle) ? bundle as CdpParams : {};
}

/** How long a target may take from launch to a usable session. */
export const START_TIMEOUT_MS = 60_000;

/**
 * `start`, or a rejection once `ms` pass without it settling. The caller
 * stops whatever was starting: a runtime that never becomes ready would
 * otherwise wedge the first cell (#52, #336).
 */
export async function withStartTimeout<T>(start: Promise<T>, what: string, ms: number = START_TIMEOUT_MS): Promise<T> {
  // Its own rejection, once the deadline has passed, is the caller's to ignore.
  start.catch(() => {});
  let timer: ReturnType<typeof setTimeout> | undefined;
  const stalled = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} did not start within ${ms / 1000}s`)), ms);
  });
  try {
    return await Promise.race([start, stalled]);
  } finally {
    clearTimeout(timer);
  }
}

/** The parsed value, or undefined for text that isn't JSON. */
export function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

export function isTargetMessage(value: unknown): value is TargetMessage {
  if (typeof value !== "object" || value === null) return false;
  const kind = (value as { kind?: unknown }).kind;
  return (kind === "iopub" || kind === "input_request") &&
    typeof (value as { barrier?: unknown }).barrier === "number";
}

/** Why a target ended: stopped by an interrupt it couldn't take in place, or anything else. */
export type ExitReason = "interrupt" | "exit";

export interface TargetEvents {
  /** `owned`: the active request wrote it itself, so it belongs to that request even when silent (BUNK-026). */
  stream(name: "stdout" | "stderr", text: string, owned?: boolean): void;
  message(msg: TargetMessage): void;
  /**
   * `note` says why, when the target was stopped on purpose. `reason` is
   * `"interrupt"` when an interrupt stopped a busy target, and `"exit"`
   * (the default) for any other end.
   */
  exit(code: number | null, note?: string, reason?: ExitReason, signal?: string | null): void;
  /** Output a cell wrote after its reply, or while another cell ran: `cell` is its CellContext.cell (BUNK-026). */
  late?(cell: number, name: "stdout" | "stderr", text: string): void;
}

/** Which cell an evaluate belongs to. */
export interface CellContext {
  cell: number;
  executionCount: number | null;
}

/** The cell a checkpoint belongs to. */
export interface CellInfo {
  seq: number;
  executionCount: number;
}

/** A line the kernel publishes on stderr for a cell, with the metadata a frontend can read. */
export interface CellNotice {
  text: string;
  metadata?: CdpParams;
}

/** What broadcastResult reports when the result can't be shown. */
export interface ResultError {
  ename: string;
  evalue: string;
  traceback: string[];
}

export class Interrupted extends Error {
  override name = "Interrupted";
}

/** BUNK-018: the runtime ended while a request was in flight, other than by an interrupt. */
export class RuntimeExited extends Error {
  override name = "RuntimeExited";
  readonly runtime: string;
  readonly code: number | null;
  readonly signal: string | null;
  constructor(runtime: string, code: number | null, signal: string | null) {
    super(signal ? `${runtime} was killed by ${signal}` : `${runtime} exited with code ${code}`);
    this.runtime = runtime;
    this.code = code;
    this.signal = signal;
  }
}
