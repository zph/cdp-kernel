// Jupyter message handling: shell, control, stdin and iopub, over any
// transport (KernelChannels) and any target (KernelTarget).
//
// Ported from startJupyterKernel in Deno's cli/js/jupyter_kernel.js
// (v2.9.6), which is Copyright 2018-2026 the Deno authors, MIT license.
// The thirteen op_jupyter_* calls into Deno's REPL isolate are replaced by
// a KernelTarget (src/target-api.ts).
//
// Nothing here imports Node: src/kernel.ts wires it to ZeroMQ, the target
// runtimes and the language service, and src/browser/ to a Web Worker.

import { type Header, type JsonObject, type KernelMessage, makeHeader, type OutgoingMessage, PROTOCOL_VERSION } from "./message.ts";
import {
  type CellContext,
  type CellInfo,
  type CellNotice,
  type ExitReason,
  Interrupted,
  type KernelTarget,
  type RestoreReport,
  RuntimeExited,
  type TargetEvents,
  type TargetMessage,
} from "./target-api.ts";
import type { Debugger } from "./debugger.ts";
import type { CellDiagnostic, CellSpan, CompletionResult, RenameResult, SignatureHelp } from "./notebook-types.ts";
import {
  type CellTransformOptions,
  CellSyntaxError,
  loadTypeStripper,
  objectLiteralCandidate,
  type TypeStripper,
  type TypeStripperName,
  transformCellWithLines,
} from "./transform.ts";
import { checkIsComplete, codePointToUtf16Index, exprAtCursor, inspectTarget, utf16ToCodePointIndex } from "./text.ts";
import { type HistoryEntry, queryHistory } from "./history.ts";
import type { EvaluateResult } from "./cdp.ts";
import { LATE_OUTPUT_MAX_BYTES, LateOutput, UNKNOWN_CELL, UNKNOWN_EARLIER_CELL } from "./late-output.ts";
import { buildTraceback, type CallFrame, type CellRecord, cellName, TRACEBACK_MIME } from "./traceback.ts";

/** The ename of an error for a cell the runtime's exit ended (BUNK-018). */
export const RUNTIME_EXITED_ENAME = "RuntimeExited";
export const INTERRUPT_ENAME = "Interrupted";
/** BUNK-042: where a cell is, for an interrupt that arrives during a checkpoint. */
const LOG_PREFIX = "[cdp-kernel]";

/** BUNK-021: how a name with no known assigning cell reads in the notice. */
const NO_ASSIGNING_CELL = "a silent request or a timer";

/** BUNK-021: the notice for the first non-silent cell after a runtime that restores state died. */
export function restoreNotice(runtime: string, reason: ExitReason, report: RestoreReport | undefined): CellNotice {
  const from = report?.from ?? null;
  const restored = report?.restored ?? [];
  const lost = report?.lost ?? [];
  const head = `${LOG_PREFIX} ${runtime} stopped (${reason})`;
  const lines: string[] = [];
  if (from === null) {
    lines.push(`${head}; its state was reset`);
  } else {
    const where = from.count === null
      ? "the newest checkpoint"
      : `${from.phase === "pre" ? "before" : "after"} cell [${from.count}]`;
    if (report?.failure !== undefined) {
      lines.push(`${head}; could not restore the bindings from ${where}, so a clean ${runtime} started`);
      lines.push(report.failure);
    } else {
      lines.push(`${head}; restored ${restored.length} ${restored.length === 1 ? "binding" : "bindings"} from ${where}${restored.length > 0 ? `: ${restored.join(", ")}` : ""}`);
    }
    // BUNK-043: the cell finished, but its post-cell checkpoint did not.
    if (from.phase === "pre" && from.cellStatus === "ok" && from.count !== null) {
      lines.push(`Cell [${from.count}] completed, but its post-cell checkpoint was not complete, so the state is from before cell [${from.count}].`);
    }
  }
  if (lost.length > 0) {
    const names = lost.map((l) => `${l.name} (${l.cell === null ? NO_ASSIGNING_CELL : `cell [${l.cell}]`})`);
    lines.push(`Lost (re-run the cell that made them): ${names.join(", ")}`);
  }
  return {
    text: lines.join("\n"),
    metadata: {
      cdp_kernel: {
        state_reset: true,
        reason,
        runtime,
        restored,
        lost: lost.map((l) => ({ name: l.name, cell: l.cell })),
        from,
        ...(report?.failure === undefined ? {} : { failure: report.failure }),
      },
    },
  };
}

const CellPhase = { Idle: "idle", PreCheckpoint: "pre-checkpoint", Eval: "eval", PostCheckpoint: "post-checkpoint" } as const;
type CellPhaseName = typeof CellPhase[keyof typeof CellPhase];

/** The parent header of late output from a cell no longer remembered: none, rather than the current cell's (BUNK-026). */
const UNKNOWN_CELL_PARENT: JsonObject = {};
/** The one seq of output with no cell, so consecutive chunks merge; real cell seqs start at 1. */
const UNKNOWN_CELL_SEQ = 0;
/** How many recent cells' parent headers are kept for their late output (BUNK-026). */
export const LATE_PARENTS_KEEP = 64;

/** The channels a frontend sends requests on. */
export type ChannelName = "shell" | "control" | "stdin";

/** A request, and which of the frontend's connections it came on. */
export interface Received {
  peer: string;
  msg: KernelMessage;
}

/** How messages reach the kernel and leave it: ZeroMQ (src/zmq-channels.ts), or a page (src/browser/). */
export interface KernelChannels {
  /** Settles once every channel can carry messages. */
  readonly ready: Promise<unknown>;
  /** The next message on a channel; null for one that is dropped (malformed, or unsigned). */
  recv(channel: ChannelName): Promise<Received | null>;
  /** Shell messages received but not yet taken by recv. */
  shellQueued(): number;
  reply(channel: ChannelName, peer: string, msg: OutgoingMessage): void;
  publish(msg: OutgoingMessage): void;
  /** How many frontends listen on stdin. */
  stdinPeers(): number;
  /** To every frontend listening on stdin. */
  sendStdin(msg: OutgoingMessage): void;
}

/** Typed completion and tooltips (src/language-service.ts). */
export interface TypeService {
  reset(): void;
  addCell(code: string): void;
  complete(code: string, cursor: number): Promise<CompletionResult | null>;
  quickInfo(code: string, cursor: number): Promise<string | null>;
  /** Type and syntax errors in a cell being edited (#514); null when unknown. */
  diagnostics?(code: string): Promise<CellDiagnostic[] | null>;
  /** The signature of the call the cursor is in, checked against the cells that ran (#522); null when unknown. */
  signature?(code: string, cursor: number): Promise<SignatureHelp | null>;
  /** Where the name at the cursor in `cells[cell]` is declared, among the frontend's cells (#522); null when unknown. */
  definition?(cells: string[], cell: number, cursor: number): Promise<CellSpan[] | null>;
  /** The edits that rename the name at the cursor across the frontend's cells, or why not (#522); null when unknown. */
  rename?(cells: string[], cell: number, cursor: number, newName: string): Promise<RenameResult | null>;
}

/** What a KernelCore gets from the process it runs in. */
export interface KernelHost {
  /** The target's name, for the banner and messages. */
  readonly runtime: string;
  readonly version: string;
  /** The TypeScript version cells are checked against; TYPESCRIPT_VERSION if not given. */
  readonly languageVersion?: string;
  readonly channels: KernelChannels;
  launchTarget(events: TargetEvents): Promise<KernelTarget>;
  /** What strips cells' types; esbuild by default (#238). */
  readonly typeStrip?: TypeStripperName | TypeStripper;
  /** A project's transform settings, e.g. a deno.json's JSX options (#13). */
  readonly transform?: CellTransformOptions;
  /** Shown once, in the first cell: e.g. why a project config wasn't used. */
  readonly warning?: string | null;
  readonly types?: TypeService | null;
  /** Returned as `capabilities` in kernel_info_reply, when set: what the host offers cells (#384). */
  readonly capabilities?: JsonObject;
  /** JupyterLab's visual debugger, for targets driven over CDP (#18). */
  createDebugger?(publish: (event: JsonObject) => void, transformOptions: () => CellTransformOptions): Debugger;
  /** usage_reply's content: the host's and the running target's (null while none runs) memory and CPU (#409). */
  usage?(target: KernelTarget | null): Promise<JsonObject>;
  /** A file's source, for the lines around a traceback frame (#322). */
  readSource?(file: string): string | undefined;
  /** Path or URL prefixes of the kernel's own runtime files, whose frames a traceback marks as library code. */
  readonly kernelFiles?: readonly string[];
  log(text: string): void;
  /**
   * A fault in the kernel's own code, caught where it would otherwise only
   * be logged: for opt-in crash reports (#422). Never a cell's error.
   */
  fault?(err: unknown, where: string): void;
  /** BUNK-009: drops every checkpoint when the frontend restarts the kernel. */
  discardCheckpoints?(): void;
  /** After shutdown_reply has gone out. */
  exit(): void;
}

/**
 * kernel_info's language_info.version when the host doesn't know the
 * TypeScript the language service uses: the major version it supports.
 */
export const TYPESCRIPT_VERSION = "6";

/**
 * The kernel's own comm target for type errors in a cell being edited
 * (#514). Jupyter has no message for diagnostics; see docs/notebooks.md
 * ("Type errors for frontends").
 */
export const DIAGNOSTICS_TARGET = "cdp-kernel.diagnostics.v1";

/**
 * The kernel's own comm target for signature help, jump to definition and
 * rename in a notebook (#522); see docs/notebooks.md ("Signatures,
 * definitions and renames for frontends").
 */
export const LANGUAGE_TARGET = "cdp-kernel.language.v1";

/** Errors from launching a target, which `KernelHost.fault` doesn't get. */
const launchFailures = new WeakSet<object>();

function fromBase64(text: string): Uint8Array {
  return Uint8Array.from(atob(text), (c) => c.charCodeAt(0));
}

/**
 * How long interrupt_request may wait on the target before it's answered
 * anyway (#121). Under the 5 s clients allow control requests (#253).
 */
const INTERRUPT_REPLY_WAIT_MS = 1_000;

/** The answer to a target's prompt: a value, or "unwind the cell" (#121). */
interface InputAnswer {
  value: string | null;
  interrupted: boolean;
}

const NO_INPUT: InputAnswer = { value: null, interrupted: false };

/** A shell message waiting its turn on the main shell or a subshell. */
interface Queued extends Received {
  /** Order in which the kernel read it from the channels (BUNK-034). */
  seq: number;
  /** Queued behind a cell that failed: answered as aborted (#123). */
  abort: boolean;
}

/**
 * Shell messages handled one at a time, in order: the main shell, or a
 * kernel subshell (JEP 91, #417), each with its own.
 */
class ShellQueue {
  readonly items: Queued[] = [];
  #wake: (() => void) | null = null;
  #closed = false;

  push(item: Queued): void {
    if (this.#closed) return;
    this.items.push(item);
    this.#wake?.();
  }

  /** The next message; null once closed. */
  async next(): Promise<Queued | null> {
    for (;;) {
      if (this.#closed) return null;
      const item = this.items.shift();
      if (item !== undefined) return item;
      await new Promise<void>((resolve) => (this.#wake = resolve));
      this.#wake = null;
    }
  }

  /** Stops taking messages; returns those still queued. */
  close(): Queued[] {
    this.#closed = true;
    const dropped = this.items.splice(0);
    this.#wake?.();
    return dropped;
  }
}

/** Cells remembered for tracebacks: a frame can be in a function any earlier cell defined. */
const MAX_CELLS = 1000;

interface ErrorContent extends JsonObject {
  ename: string;
  evalue: string;
  traceback: string[];
}

/** The error reply for a subshell that doesn't exist (#417). */
function subshellNotFound(evalue: string): JsonObject {
  return { status: "error", ename: "SubshellNotFound", evalue, traceback: [`SubshellNotFound: ${evalue}`] };
}

/** Shell requests other than execute_request, and their reply types. */
const SHELL_REPLIES: Record<string, string> = {
  kernel_info_request: "kernel_info_reply",
  complete_request: "complete_reply",
  is_complete_request: "is_complete_reply",
  inspect_request: "inspect_reply",
  history_request: "history_reply",
  comm_info_request: "comm_info_reply",
};

/** Runtime inspection text without its Type and Signature lines, which the declared type replaces. */
function withoutSignature(text: string): string {
  return text.split("\n").filter((line) => !/^(?:Type|Signature): /.test(line)).join("\n");
}

/** A TypeScript completion kind as a Jupyter completion type (JupyterLab picks its icon by these). */
function jupyterType(kind: string | undefined): string {
  switch (kind) {
    case undefined:
      return "<unknown>";
    case "var":
    case "let":
    case "const":
    case "local var":
    case "parameter":
      return "variable";
    case "local function":
      return "function";
    case "type":
    case "alias":
      return "type";
    default:
      return kind;
  }
}

export class KernelCore {
  readonly #host: KernelHost;
  readonly #channels: KernelChannels;
  readonly #runtime: string;
  readonly #typeStrip: TypeStripperName | TypeStripper;
  #projectWarning: string | null;
  #noticeShownFor: KernelTarget | null = null;
  /** JupyterLab's visual debugger, for targets driven over CDP (#18). */
  readonly #debugger: Debugger | null;
  /** Typed completion from TypeScript's language service (#273). */
  readonly #types: TypeService | null;
  /** Cells run with store_history, for history_request (#10). */
  readonly #history: HistoryEntry[] = [];
  /** Cells that ran, by the name their script ran under, for tracebacks (#322). */
  readonly #cells = new Map<string, CellRecord>();
  readonly #session = crypto.randomUUID();
  #target: KernelTarget | null = null;
  #targetStarting: Promise<KernelTarget> | null = null;
  #executionCount = 0;
  #parent: JsonObject = {};
  #allowStdin = false;
  /** Cells and comm handlers running in the target. */
  #running = 0;
  /** A cell is running: its parent header and allow_stdin hold until it ends (#417). */
  #cellRunning = false;
  /** Requests in flight that evaluate in the target; their output is theirs, never late (BUNK-026). */
  #evaluatingRequests = 0;
  /** stop_on_error (#123): the message being handled was queued behind a failed cell. */
  #aborting = false;
  /** Shell messages read so far, nulls included (BUNK-034). */
  #shellReceived = 0;
  /** Main-shell executes read at or before this are aborted (BUNK-034). */
  #abortThrough = 0;
  #cellSeq = 0;
  readonly #cellParents = new Map<number, { parent: JsonObject; executionCount: number | null }>();
  /** Cells whose execute_reply is not sent yet: what their async context writes meanwhile is ordinary output (BUNK-026). */
  readonly #unreplied = new Set<number>();
  readonly #late = new LateOutput();
  /** Non-silent executes in flight, whole request included: untagged output during one is that cell's (BUNK-026). */
  #nonSilentExecutes = 0;
  /** The parent header of the latest non-silent execute_request: where output with no cell is shown at once. */
  #lastNonSilentParent: JsonObject | null = null;
  /** Messages without a subshell_id, in the order they came. */
  readonly #mainShell = new ShellQueue();
  /** Kernel subshells (JEP 91, #417): subshell_id -> its queue. */
  readonly #subshells = new Map<string, ShellQueue>();
  /** The input_request waiting for its input_reply, if any. */
  #input: { msgId: string; settle: (answer: InputAnswer) => void } | null = null;
  /** An interrupt is waiting on the target. */
  #interrupting = false;
  /** Ends the cell waiting for the target to start, while one is (#336). */
  #interruptStart: (() => void) | null = null;
  /** The shell message being handled, and since when. */
  #handling: { msgType: string; msgId: string; since: number } | null = null;
  // Open comms, for comm_info_request: comm_id -> target_name (#9).
  readonly #comms = new Map<string, string>();
  #shuttingDown = false;
  /** BUNK-042: the stage of the cell being executed. */
  #phase: CellPhaseName = CellPhase.Idle;
  /** BUNK-042: an interrupt arrived while the pre-cell checkpoint was being taken. */
  #interruptedBeforeRun = false;
  /** BUNK-021: a runtime that restores state died; the next non-silent cell gets one notice. */
  #resetPending: { reason: ExitReason } | null = null;

  constructor(host: KernelHost) {
    this.#host = host;
    this.#channels = host.channels;
    this.#runtime = host.runtime;
    this.#typeStrip = host.typeStrip ?? "esbuild";
    this.#projectWarning = host.warning ?? null;
    this.#types = host.types ?? null;
    this.#debugger = host.createDebugger?.((event) => this.#publish("debug_event", event), () => this.#transformOptions()) ?? null;
  }

  async run(): Promise<void> {
    // Start the runtime eagerly so the first cell doesn't pay for it.
    this.#ensureTarget().catch((err) => this.#log(`target failed to start: ${err}`));
    // Transforms are synchronous, so the stripper loads before any cell.
    if (typeof this.#typeStrip === "string") await loadTypeStripper(this.#typeStrip);
    // No shell or control reply until every port is bound: a client that
    // has kernel_info_reply goes on to the heartbeat port (#438).
    await this.#channels.ready;
    await Promise.all([this.#readShell(), this.#runShell(this.#mainShell),
      this.#loop("control", (m, p) => this.#handleControl(m, p)),
      this.#loop("stdin", (m) => this.#handleStdin(m))]);
  }

  /** What SIGINT does: interrupt the cell, or the prompt it waits on. */
  interrupt(): Promise<void> {
    return this.#interrupt();
  }

  /** The process is exiting: a target that exits now isn't reported. */
  stopping(): void {
    this.#shuttingDown = true;
  }

  #log(text: string): void {
    this.#host.log(text);
  }

  /** A state dump, for a kernel that has stopped answering (#237). */
  async logState(): Promise<void> {
    const handling = this.#handling;
    const target = this.#target;
    let targetState: unknown = target === null ? (this.#targetStarting === null ? null : "starting") : target.runtime;
    if (target?.diagnose) targetState = await target.diagnose().catch((err) => `diagnose failed: ${err}`);
    this.#log(`state: ${JSON.stringify({
      shell: handling && { msgType: handling.msgType, msgId: handling.msgId, ms: Date.now() - handling.since },
      queued: this.#mainShell.items.length + this.#channels.shellQueued(),
      subshells: this.#subshells.size,
      running: this.#running,
      interrupting: this.#interrupting,
      awaitingInput: this.#input !== null,
      target: targetState,
    })}`);
  }

  #transformOptions(): CellTransformOptions {
    return { ...this.#host.transform, typeStrip: this.#typeStrip };
  }

  // --- comms (#9) ------------------------------------------------------------

  #trackComm(msgType: string, content: JsonObject): void {
    const commId = typeof content.comm_id === "string" ? content.comm_id : null;
    if (commId === null) return;
    if (msgType === "comm_open" && typeof content.target_name === "string") this.#comms.set(commId, content.target_name);
    else if (msgType === "comm_close") this.#comms.delete(commId);
  }

  #commInfo(content: JsonObject): JsonObject {
    const filter = typeof content.target_name === "string" ? content.target_name : null;
    const comms: JsonObject = {};
    for (const [commId, targetName] of this.#comms) {
      if (filter === null || filter === targetName) comms[commId] = { target_name: targetName };
    }
    return comms;
  }

  /**
   * A message for one of the kernel's own comms (#514, #522), which it
   * answers itself, without the runtime. False for any other comm.
   */
  async #kernelComm(msg: KernelMessage): Promise<boolean> {
    const type = msg.header.msg_type;
    const commId = String(msg.content.comm_id ?? "");
    const parent = msg.header;
    if (type === "comm_open") {
      const target = msg.content.target_name;
      if (target !== DIAGNOSTICS_TARGET && target !== LANGUAGE_TARGET) return false;
      const supported = target === DIAGNOSTICS_TARGET ? this.#types?.diagnostics !== undefined : this.#types?.signature !== undefined;
      // No language service (--no-language-service): as for an unknown target.
      if (!supported) this.#publish("comm_close", { comm_id: commId, data: {} }, { parent });
      else this.#comms.set(commId, target);
      return true;
    }
    const target = this.#comms.get(commId);
    if (target !== DIAGNOSTICS_TARGET && target !== LANGUAGE_TARGET) return false;
    if (type === "comm_close") {
      this.#comms.delete(commId);
      return true;
    }
    const data = (msg.content.data ?? {}) as JsonObject;
    const answer = target === DIAGNOSTICS_TARGET ? await this.#diagnosticsAnswer(data) : await this.#languageAnswer(data);
    this.#publish("comm_msg", { comm_id: commId, data: { request: data.request ?? null, ...answer } }, { parent });
    return true;
  }

  async #diagnosticsAnswer(data: JsonObject): Promise<JsonObject> {
    const code = typeof data.code === "string" ? data.code : "";
    const found = (await this.#types?.diagnostics?.(code)) ?? null;
    // Offsets in code points, as cursor_pos is.
    const diagnostics = found?.map((d) => ({
      start: utf16ToCodePointIndex(code, d.start),
      end: utf16ToCodePointIndex(code, d.end),
      severity: d.severity,
      code: d.code,
      message: d.message,
    })) ?? null;
    return { diagnostics };
  }

  /** The answer to a `cdp-kernel.language.v1` request; offsets are code points. */
  async #languageAnswer(data: JsonObject): Promise<JsonObject> {
    const types = this.#types;
    if (data.op === "signature") {
      const code = typeof data.code === "string" ? data.code : "";
      const cursor = typeof data.cursor === "number" ? codePointToUtf16Index(code, data.cursor) : code.length;
      return { signature: (await types?.signature?.(code, cursor)) ?? null };
    }
    if (data.op !== "definition" && data.op !== "rename") return { error: `unknown op: ${JSON.stringify(data.op ?? null)}` };
    const { cells, cell, cursor } = data;
    // A request this can't read gets the answer for "can't tell".
    const unknown = data.op === "definition" ? { locations: null } : { edits: null };
    if (!Array.isArray(cells) || !cells.every((c) => typeof c === "string")) return unknown;
    if (typeof cell !== "number" || !Number.isInteger(cell) || cell < 0 || cell >= cells.length) return unknown;
    if (typeof cursor !== "number") return unknown;
    const texts = cells as string[];
    const utf16 = codePointToUtf16Index(texts[cell], cursor);
    const span = (s: CellSpan) => ({
      cell: s.cell,
      start: utf16ToCodePointIndex(texts[s.cell], s.start),
      end: utf16ToCodePointIndex(texts[s.cell], s.end),
    });
    if (data.op === "definition") {
      const found = (await types?.definition?.(texts, cell, utf16)) ?? null;
      return { locations: found?.map(span) ?? null };
    }
    if (typeof data.newName !== "string") return unknown;
    const found = (await types?.rename?.(texts, cell, utf16, data.newName)) ?? null;
    if (found === null) return unknown;
    if ("error" in found) return { error: found.error };
    return { edits: found.edits.map((e) => ({ ...span(e), text: e.text })) };
  }

  /** A frontend comm message. The busy/idle status around it is the caller's. */
  async #handleComm(msg: KernelMessage): Promise<void> {
    if (await this.#kernelComm(msg)) return;
    const type = msg.header.msg_type;
    const commId = String(msg.content.comm_id ?? "");
    const target = await this.#ensureTarget();
    // Kernel messages the handlers send are replies to this message, unless
    // it came on a subshell while a cell runs (#417): the target's output
    // doesn't say which it came from, so it stays the cell's.
    if (!this.#cellRunning) {
      this.#parent = msg.header;
      this.#allowStdin = false;
    }
    const parent = msg.header;
    let handled = false;
    this.#running++;
    try {
      const result = await target.dispatchComm(type, msg.content, msg.metadata, msg.buffers);
      if ("error" in result) {
        const { name, message, stack } = result.error;
        this.#publish("stream", { name: "stderr", text: `Error in ${type} handler: ${stack || `${name}: ${message}`}\n` }, { parent });
      } else {
        handled = result.handled;
      }
    } catch (err) {
      if (!(err instanceof Interrupted)) throw err;
      this.#publish("stream", { name: "stderr", text: `${type} handler interrupted\n` }, { parent });
    } finally {
      this.#running--;
    }
    await target.flush().catch(() => {});
    if (type === "comm_open") {
      if (handled) {
        this.#comms.set(commId, String(msg.content.target_name ?? ""));
      } else {
        // An unknown target, or a handler that failed: the protocol asks the
        // kernel to close the comm so the frontend doesn't wait on it.
        this.#publish("comm_close", { comm_id: commId, data: {} }, { parent });
      }
    } else if (type === "comm_close") {
      this.#comms.delete(commId);
    }
  }

  // --- target lifecycle -----------------------------------------------------

  #ensureTarget(): Promise<KernelTarget> {
    if (this.#target) return Promise.resolve(this.#target);
    // Not before the kernel's own ports are bound: a Deno runtime binds its
    // inspector to port 0 within milliseconds of starting and can take a
    // connection-file port the kernel is still binding (#257).
    this.#targetStarting ??= this.#channels.ready.then(() => this.#host.launchTarget(this.#targetEvents())).then(async (target) => {
      // Before any cell runs on it, so breakpoints already apply.
      await this.#debugger?.attachTarget(target.debug ?? null);
      this.#target = target;
      this.#targetStarting = null;
      return target;
    }, (err) => {
      this.#targetStarting = null;
      // Usually the user's environment (a missing runtime, a bad config),
      // not a kernel fault, and its message quotes the child's stderr.
      if (typeof err === "object" && err !== null) launchFailures.add(err);
      throw err;
    });
    return this.#targetStarting;
  }

  /**
   * The target for a cell. An interrupt while it starts ends the cell; the
   * start goes on, bounded by the target's own deadline, for the next one (#336).
   */
  async #targetForCell(): Promise<KernelTarget> {
    if (this.#target) return this.#target;
    const interrupted = new Promise<never>((_, reject) => {
      this.#interruptStart = () => reject(new Interrupted("Execution interrupted"));
    });
    try {
      return await Promise.race([this.#ensureTarget(), interrupted]);
    } finally {
      this.#interruptStart = null;
    }
  }

  /** Tells the host of a fault in the kernel's own code; a target that failed to launch isn't one (#422). */
  #fault(err: unknown, where: string): void {
    if (typeof err === "object" && err !== null && launchFailures.has(err)) return;
    this.#host.fault?.(err, where);
  }

  #targetEvents(): TargetEvents {
    return {
      stream: (name, text, owned) => {
        if (owned === true || this.#nonSilentExecutes > 0 || this.#target?.holdsLateOutput !== true) {
          this.#publish("stream", { name, text });
          return;
        }
        // BUNK-026: no non-silent cell is running, so this output belongs to none of them.
        this.#publish("stream", { name, text }, { parent: this.#lastNonSilentParent ?? UNKNOWN_CELL_PARENT });
        this.#late.add(UNKNOWN_CELL_SEQ, UNKNOWN_CELL, name, text);
      },
      late: (cell, name, text) => {
        const known = this.#cellParents.get(cell);
        // An evicted cell gets an empty parent header, never the current cell's.
        this.#publish("stream", { name, text }, { parent: known === undefined ? UNKNOWN_CELL_PARENT : known.parent });
        if (!this.#unreplied.has(cell)) this.#holdLate(cell, name, text);
      },
      message: (msg) =>
        void this.#onTargetMessage(msg).catch((err) => {
          this.#log(`error handling target message: ${err}`);
          this.#fault(err, "target message");
        }),
      exit: (code, note, reason = "exit") => {
        // Captured before #target is dropped (re-review L5): node and deno never set #resetPending.
        const restoresState = this.#target?.restoresState === true;
        this.#target = null;
        // What its cells declared died with it.
        this.#types?.reset();
        // Its prompt, if any, died with it; a late reply is dropped.
        this.#input = null;
        void this.#debugger?.attachTarget(null);
        // Its comms died with it: tell the frontends, so a widget or a
        // Ganymede host comm isn't left waiting on a runtime that is gone,
        // and the next runtime can open its own (#461).
        if (!this.#shuttingDown) {
          for (const commId of this.#comms.keys()) this.#publish("comm_close", { comm_id: commId, data: {} });
        }
        this.#comms.clear();
        if (!this.#shuttingDown) {
          const text = note ?? `[cdp-kernel] ${this.#runtime} exited (${code}); restarting on next cell`;
          // The metadata tells a frontend the runtime's state is gone, so it needn't match the text.
          // BUNK-021: a target that restores state announces the reset once, with the restore notice, not here.
          const metadata = restoresState
            ? { cdp_kernel: { runtime_exited: true, reason, runtime: this.#runtime } }
            : { cdp_kernel: { state_reset: true, reason, runtime: this.#runtime } };
          this.#publish("stream", { name: "stderr", text: `\n${text}\n` }, { metadata });
          if (restoresState) this.#resetPending = { reason };
        }
      },
    };
  }

  #holdLate(cell: number, name: "stdout" | "stderr", text: string): void {
    const known = this.#cellParents.get(cell);
    this.#late.add(cell, known === undefined ? UNKNOWN_EARLIER_CELL : known.executionCount, name, text);
  }

  /** BUNK-026: tells the cell now starting what an earlier one wrote after it finished. */
  #publishLate(): void {
    const { blocks, dropped } = this.#late.take();
    for (const block of blocks) {
      if (block.executionCount === UNKNOWN_CELL) {
        this.#publish("stream", { name: "stderr", text: `[cdp-kernel] output from an unknown cell:\n${block.text}` });
        continue;
      }
      const which = block.executionCount === UNKNOWN_EARLIER_CELL
        ? "an earlier cell"
        : block.executionCount === null ? "a silent request" : `[${block.executionCount}]`;
      this.#publish("stream", { name: "stderr", text: `[cdp-kernel] output from cell ${which} after it finished:\n${block.text}` });
    }
    if (dropped > 0) {
      this.#publish("stream", { name: "stderr", text: `[cdp-kernel] ${dropped} more bytes of late output were dropped (limit ${LATE_OUTPUT_MAX_BYTES / 2 ** 20} MiB)\n` });
    }
  }

  async #onTargetMessage(msg: TargetMessage): Promise<void> {
    if (msg.kind === "iopub") {
      this.#trackComm(msg.msg_type, msg.content);
      this.#publish(msg.msg_type, msg.content, {
        metadata: msg.metadata,
        buffers: msg.buffers.map(fromBase64),
      });
      return;
    }
    // The answer goes to the target that asked, not one started since.
    const target = this.#target;
    let answer = NO_INPUT;
    try {
      answer = await this.#requestInput(msg.prompt, msg.password);
    } finally {
      // Always answer exactly once so the target's blocking read returns.
      if (target !== null && target === this.#target) target.replyInput(answer.value, answer.interrupted);
    }
  }

  async #interrupt(): Promise<void> {
    if (this.#phase === CellPhase.PreCheckpoint) this.#interruptedBeforeRun = true;
    // A target blocked reading its prompt's answer can't run
    // terminateExecution, and would never answer it. Make the prompt throw
    // instead, which ends the cell (#121).
    const input = this.#input;
    if (input !== null) {
      this.#input = null;
      input.settle({ value: null, interrupted: true });
      return;
    }
    if (this.#interruptStart !== null) {
      this.#interruptStart();
      return;
    }
    // BUNK-039: a target that can be busy with no cell running (Bun) gets the interrupt anyway.
    if (!this.#target || (this.#running === 0 && this.#target.interruptsWhenIdle !== true)) return;
    this.#interrupting = true;
    try {
      await this.#target.interrupt();
    } finally {
      this.#interrupting = false;
    }
  }

  // --- messaging --------------------------------------------------------------

  #message(
    msgType: string,
    content: JsonObject,
    parentHeader: JsonObject,
    extra: { header?: Header; metadata?: JsonObject; buffers?: Uint8Array[] } = {},
  ): OutgoingMessage {
    return {
      header: extra.header ?? makeHeader(this.#session, msgType),
      parentHeader,
      metadata: extra.metadata ?? {},
      content,
      buffers: extra.buffers ?? [],
    };
  }

  #publish(msgType: string, content: JsonObject, extra: { metadata?: JsonObject; buffers?: Uint8Array[]; parent?: JsonObject } = {}): void {
    this.#channels.publish(this.#message(msgType, content, extra.parent ?? this.#parent, extra));
  }

  #status(state: "busy" | "idle", parent: JsonObject): void {
    this.#publish("status", { execution_state: state }, { parent });
  }

  #reply(channel: ChannelName, peer: string, request: KernelMessage, msgType: string, content: JsonObject): void {
    this.#channels.reply(channel, peer, this.#message(msgType, content, request.header));
  }

  async #loop(channel: ChannelName, handle: (msg: KernelMessage, peer: string) => Promise<void>): Promise<void> {
    while (!this.#shuttingDown) {
      const received = await this.#channels.recv(channel);
      // Malformed, or on ZeroMQ unsigned or forged: dropped, as in Deno.
      if (received === null) continue;
      try {
        await handle(received.msg, received.peer);
      } catch (err) {
        this.#log(`error handling message: ${err instanceof Error ? err.stack : err}`);
        this.#fault(err, `${channel} handler`);
      }
    }
  }

  /**
   * Takes every shell message as it comes and queues it for the main shell
   * or its subshell, so a subshell's message isn't stuck behind a running
   * cell (#417).
   */
  async #readShell(): Promise<void> {
    while (!this.#shuttingDown) {
      const received = await this.#channels.recv("shell");
      const seq = ++this.#shellReceived;
      // Malformed, or on ZeroMQ unsigned or forged: dropped, as in Deno.
      if (received === null) continue;
      const subshellId = received.msg.header.subshell_id;
      if (typeof subshellId !== "string") {
        this.#mainShell.push({ ...received, seq, abort: this.#abortsRequest(received.msg, seq) });
        continue;
      }
      const queue = this.#subshells.get(subshellId);
      if (queue === undefined) {
        this.#refuseShell(received, `No subshell with id ${subshellId}`);
      } else if (received.msg.header.msg_type === "execute_request") {
        // Cells share one target and one parent header, so a cell sent on
        // a subshell waits its turn on the main shell.
        this.#mainShell.push({ ...received, seq, abort: this.#abortsRequest(received.msg, seq) });
      } else {
        queue.push({ ...received, seq, abort: false });
      }
    }
  }

  /** BUNK-034: a main-shell execute_request read before a stop_on_error failure was reported is aborted. */
  #abortsRequest(msg: KernelMessage, seq: number): boolean {
    return msg.header.msg_type === "execute_request" && seq <= this.#abortThrough;
  }

  /**
   * Answers a shell message for a subshell that doesn't exist, or was
   * deleted with the message queued, so the frontend doesn't wait on it.
   */
  #refuseShell({ peer, msg }: Received, evalue: string): void {
    const type = msg.header.msg_type;
    this.#log(`refusing ${type}: ${evalue}`);
    this.#status("busy", msg.header);
    const replyType = type === "execute_request" ? "execute_reply" : SHELL_REPLIES[type];
    if (replyType !== undefined) this.#reply("shell", peer, msg, replyType, subshellNotFound(evalue));
    // As for an unknown target: the frontend shouldn't wait on the comm.
    if (type === "comm_open") this.#publish("comm_close", { comm_id: String(msg.content.comm_id ?? ""), data: {} }, { parent: msg.header });
    this.#status("idle", msg.header);
  }

  /** Handles one queue's messages in turn. */
  async #runShell(queue: ShellQueue): Promise<void> {
    const main = queue === this.#mainShell;
    while (!this.#shuttingDown) {
      const queued = await queue.next();
      if (queued === null) return;
      const { peer, msg } = queued;
      try {
        if (main) {
          this.#aborting = queued.abort;
          this.#handling = { msgType: msg.header.msg_type, msgId: msg.header.msg_id, since: Date.now() };
        }
        await this.#handleShell(msg, peer);
      } catch (err) {
        this.#log(`error handling message: ${err instanceof Error ? err.stack : err}`);
        this.#fault(err, "shell handler");
      } finally {
        if (main) this.#handling = null;
      }
    }
  }

  #kernelInfo(): JsonObject {
    const versions = this.#target?.versions;
    return {
      status: "ok",
      protocol_version: PROTOCOL_VERSION,
      implementation: "cdp-kernel",
      implementation_version: this.#host.version,
      language_info: {
        name: "typescript",
        version: this.#host.languageVersion ?? TYPESCRIPT_VERSION,
        // JupyterLab's LSP adapter picks the language server by a language
        // it derives from this MIME type, not from name: it drops the type
        // and an "x-" prefix, so "text/x.typescript" became "x.typescript"
        // and matched no server (#400). This is CodeMirror's MIME type for
        // TypeScript and in jupyter-lsp's typescript-language-server spec.
        mimetype: "application/typescript",
        file_extension: ".ts",
        pygments_lexer: "typescript",
        codemirror_mode: "typescript",
        nbconvert_exporter: "script",
      },
      // The runtime's versions are known once it is up.
      banner: versions ? `cdp-kernel on ${this.#runtime} ${versions.runtime} (${versions.engine || "?"})` : `cdp-kernel on ${this.#runtime}`,
      help_links: [],
      debugger: this.#debugger !== null,
      // What current ipykernel advertises; JupyterLab itself goes by the
      // kernelspec's metadata.debugger.
      supported_features: [...(this.#debugger !== null ? ["debugger"] : []), "kernel subshells"],
      ...(this.#host.capabilities ? { capabilities: this.#host.capabilities } : {}),
    };
  }

  // --- control channel ------------------------------------------------------

  async #handleControl(msg: KernelMessage, peer: string): Promise<void> {
    // A frontend polls usage, and measuring can take a moment (`ps` on
    // macOS): answer it beside the queue, so an interrupt or shutdown
    // never waits behind a poll (#409).
    if (msg.header.msg_type === "usage_request") {
      void this.#handleControlRequest(msg, peer).catch((err) => this.#log(`usage_request failed: ${err}`));
      return;
    }
    return this.#handleControlRequest(msg, peer);
  }

  async #handleControlRequest(msg: KernelMessage, peer: string): Promise<void> {
    // Every request is wrapped in busy/idle, as on shell (#124). JupyterLab
    // treats a debug request as done only once the kernel reports idle for
    // it. (Jupyter Server leaves debug_request out of the kernel's status.)
    this.#status("busy", msg.header);
    try {
      await this.#controlRequest("control", msg, peer);
    } finally {
      this.#status("idle", msg.header);
    }
  }

  /** Control requests; shutdown and interrupt may also arrive on shell (#124). */
  async #controlRequest(channel: ChannelName, msg: KernelMessage, peer: string): Promise<void> {
    switch (msg.header.msg_type) {
      case "kernel_info_request":
        this.#reply(channel, peer, msg, "kernel_info_reply", this.#kernelInfo());
        break;
      case "interrupt_request":
        // Answer even if the target doesn't (#121); the interrupt goes on.
        await Promise.race([
          this.#interrupt().catch((err) => this.#log(`interrupt failed: ${err}`)),
          new Promise((r) => setTimeout(r, INTERRUPT_REPLY_WAIT_MS)),
        ]);
        this.#reply(channel, peer, msg, "interrupt_reply", { status: "ok" });
        break;
      case "create_subshell_request": {
        const subshellId = crypto.randomUUID();
        const queue = new ShellQueue();
        this.#subshells.set(subshellId, queue);
        void this.#runShell(queue);
        this.#reply(channel, peer, msg, "create_subshell_reply", { status: "ok", subshell_id: subshellId });
        break;
      }
      case "delete_subshell_request": {
        const subshellId = String(msg.content.subshell_id ?? "");
        const queue = this.#subshells.get(subshellId);
        if (queue === undefined) {
          this.#reply(channel, peer, msg, "delete_subshell_reply", subshellNotFound(`No subshell with id ${subshellId}`));
          break;
        }
        // A message it is handling finishes; what's queued is refused.
        this.#subshells.delete(subshellId);
        for (const dropped of queue.close()) this.#refuseShell(dropped, `Subshell ${subshellId} was deleted`);
        this.#reply(channel, peer, msg, "delete_subshell_reply", { status: "ok" });
        break;
      }
      case "list_subshell_request":
        this.#reply(channel, peer, msg, "list_subshell_reply", { status: "ok", subshell_id: [...this.#subshells.keys()] });
        break;
      case "usage_request": {
        // Without starting a target: a frontend polls this (#409). A host
        // that can't measure anything still answers, so the frontend
        // doesn't wait out its timeout.
        const usage = this.#host.usage?.(this.#target).catch((err): JsonObject => {
          this.#log(`usage_request failed: ${err}`);
          return {};
        });
        this.#reply(channel, peer, msg, "usage_reply", (await usage) ?? {});
        break;
      }
      case "debug_request": {
        let reply: JsonObject;
        if (this.#debugger === null) {
          reply = { type: "response", request_seq: msg.content.seq, command: msg.content.command, success: false, message: `${this.#runtime} targets have no debugger`, body: {} };
        } else {
          // Everything but debugInfo talks to the target, so make sure there is one.
          if (msg.content.command !== "debugInfo") await this.#ensureTarget().catch(() => null);
          reply = await this.#debugger.handle(msg.content) as JsonObject;
        }
        this.#reply(channel, peer, msg, "debug_reply", reply);
        break;
      }
      case "shutdown_request": {
        const restart = msg.content.restart === true;
        this.#reply(channel, peer, msg, "shutdown_reply", { status: "ok", restart });
        this.#shuttingDown = true;
        this.#host.discardCheckpoints?.();
        this.#target?.kill();
        // Frontends spawn a fresh kernel even on restart; exit after the
        // reply has had a moment to flush (denoland/deno#20556).
        setTimeout(() => this.#host.exit(), 100);
        break;
      }
    }
  }

  // --- shell channel ----------------------------------------------------------

  async #handleShell(msg: KernelMessage, peer: string): Promise<void> {
    const type = msg.header.msg_type;
    if (type === "execute_request") return this.#asEvaluatingRequest(() => this.#executeCounted(msg, peer));
    this.#status("busy", msg.header);
    try {
      switch (type) {
        case "kernel_info_request":
          // Without waiting for the runtime: clients probe with kernel_info
          // while it starts, and re-send until answered (#253).
          this.#reply("shell", peer, msg, "kernel_info_reply", this.#kernelInfo());
          break;
        case "complete_request":
          this.#reply("shell", peer, msg, "complete_reply", await this.#asEvaluatingRequest(() => this.#complete(msg)));
          break;
        case "is_complete_request":
          this.#reply("shell", peer, msg, "is_complete_reply", checkIsComplete(String(msg.content.code ?? "")));
          break;
        case "inspect_request":
          this.#reply("shell", peer, msg, "inspect_reply", await this.#asEvaluatingRequest(() => this.#inspect(msg)));
          break;
        case "history_request":
          this.#reply("shell", peer, msg, "history_reply", { status: "ok", history: queryHistory(this.#history, msg.content) });
          break;
        case "comm_info_request":
          this.#reply("shell", peer, msg, "comm_info_reply", { status: "ok", comms: this.#commInfo(msg.content) });
          break;
        case "comm_open":
        case "comm_msg":
        case "comm_close":
          await this.#asEvaluatingRequest(() => this.#handleComm(msg));
          break;
        case "shutdown_request":
        case "interrupt_request":
          // Deprecated on shell, but still allowed, and ipykernel takes them.
          await this.#controlRequest("shell", msg, peer);
          break;
        default:
          this.#log(`ignoring unknown shell message ${type}`);
      }
    } catch (err) {
      // E.g. the runtime failed to launch. Answer anyway, so the frontend
      // doesn't wait on the request forever (#125).
      const replyType = SHELL_REPLIES[type];
      if (replyType !== undefined) {
        const name = err instanceof Error ? err.name : "Error";
        const message = err instanceof Error ? err.message : String(err);
        const error: ErrorContent = { ename: name, evalue: message, traceback: [`${name}: ${message}`] };
        this.#reply("shell", peer, msg, replyType, { status: "error", ...error });
      }
      throw err;
    } finally {
      this.#status("idle", msg.header);
    }
  }

  /**
   * The tooltip (Shift-Tab) for the name at the cursor (#10): its declared
   * type, signature and JSDoc when the language service knows them (#274),
   * then what the runtime finds.
   */
  async #inspect(msg: KernelMessage): Promise<JsonObject> {
    const code = String(msg.content.code ?? "");
    const cursorCp = typeof msg.content.cursor_pos === "number"
      ? msg.content.cursor_pos
      : utf16ToCodePointIndex(code, code.length);
    const cursor = codePointToUtf16Index(code, cursorCp);
    const path = inspectTarget(code, cursor);
    const detail = msg.content.detail_level === 1 ? 1 : 0;
    const [runtime, typed] = await Promise.all([
      path === null ? null : (async () => (await this.#ensureTarget()).inspect(path, detail))(),
      this.#types?.quickInfo(code, cursor) ?? null,
    ]);
    const text = typed === null ? runtime : runtime === null ? typed : `${typed}\n\n${withoutSignature(runtime)}`;
    return text === null
      ? { status: "ok", found: false, data: {}, metadata: {} }
      : { status: "ok", found: true, data: { "text/plain": text }, metadata: {} };
  }

  async #complete(msg: KernelMessage): Promise<JsonObject> {
    const code = String(msg.content.code ?? "");
    const cursorCp = typeof msg.content.cursor_pos === "number"
      ? msg.content.cursor_pos
      : utf16ToCodePointIndex(code, code.length);
    const cursor = codePointToUtf16Index(code, cursorCp);
    // Both at once: the language service may not answer within its budget.
    const [runtime, typed] = await Promise.all([
      this.#runtimeCompletions(code, cursor),
      this.#types?.complete(code, cursor) ?? null,
    ]);
    // Declared types first, then what only the runtime knows (a property
    // added at runtime, a global defined by a library).
    let matches = runtime.matches;
    let start = runtime.start;
    const kinds = new Map<string, string>();
    if (typed !== null && typed.start === runtime.start) {
      for (const entry of typed.entries) kinds.set(entry.name, entry.kind);
      matches = [...kinds.keys(), ...runtime.matches.filter((name) => !kinds.has(name))];
    } else if (typed !== null && typed.entries.length > 0 && runtime.matches.length === 0) {
      // An expression the runtime can't complete, e.g. inside a call.
      for (const entry of typed.entries) kinds.set(entry.name, entry.kind);
      matches = [...kinds.keys()];
      start = typed.start;
    }
    const cursorStart = utf16ToCodePointIndex(code, start);
    return {
      status: "ok",
      matches,
      cursor_start: cursorStart,
      cursor_end: cursorCp,
      metadata: kinds.size === 0 ? {} : {
        // JupyterLab shows each match's type as an icon.
        _jupyter_types_experimental: matches.map((text) => ({
          start: cursorStart,
          end: cursorCp,
          text,
          type: jupyterType(kinds.get(text)),
        })),
      },
    };
  }

  /** Completion from the runtime's values: property names, globals, lexical names. */
  async #runtimeCompletions(code: string, cursor: number): Promise<{ matches: string[]; start: number }> {
    const expr = exprAtCursor(code, cursor);
    const target = await this.#ensureTarget();
    const dot = expr.lastIndexOf(".");
    if (dot !== -1) {
      const prefix = expr.slice(dot + 1);
      const matches = (await target.propertyNames(expr.slice(0, dot)))
        .filter((name) => name.startsWith(prefix) && !name.startsWith("Symbol("));
      return { matches, start: cursor - prefix.length };
    }
    const names = new Set([...(await target.propertyNames("globalThis")), ...(await target.lexicalNames())]);
    const matches = [...names].filter((name) => name.startsWith(expr) && !name.startsWith("__cdpk")).sort();
    return { matches, start: cursor - expr.length };
  }

  async #requestInput(prompt: string, password: boolean): Promise<InputAnswer> {
    // The target asked while an interrupt was already waiting on it.
    if (this.#interrupting) return { value: null, interrupted: true };
    const parent = this.#parent;
    if (!this.#allowStdin || typeof parent.msg_id !== "string") return NO_INPUT;
    if (this.#channels.stdinPeers() === 0) await new Promise((r) => setTimeout(r, 100));
    if (this.#channels.stdinPeers() === 0) return NO_INPUT;
    const header = makeHeader(this.#session, "input_request");
    const answer = new Promise<InputAnswer>((settle) => (this.#input = { msgId: header.msg_id, settle }));
    this.#channels.sendStdin(this.#message("input_request", { prompt, password }, parent, { header }));
    return answer;
  }

  /** stdin carries only input_replys. */
  async #handleStdin(reply: KernelMessage): Promise<void> {
    if (reply.header.msg_type !== "input_reply") return;
    const input = this.#input;
    // A reply with nothing waiting is late (its prompt was interrupted), and
    // one naming another request is for an earlier prompt: drop both rather
    // than answer the next prompt with them (#121). Some clients
    // (jupyter_client's input()) send no parent header, so only a present
    // one is checked.
    if (input === null) return;
    const parentId = reply.parentHeader.msg_id;
    if (typeof parentId === "string" && parentId !== "" && parentId !== input.msgId) return;
    this.#input = null;
    input.settle({ value: typeof reply.content.value === "string" ? reply.content.value : null, interrupted: false });
  }

  /**
   * The structured form of a cell's error, and the classic lines with cell
   * frames pointing at the cell's own lines. Null, with `error` as it was,
   * if it can't be built: the user must always get the traceback.
   */
  #structuredTraceback(error: ErrorContent, stack: string, callFrames: CallFrame[] | undefined, cell: CellRecord): JsonObject | null {
    try {
      const traceback = buildTraceback({ ename: error.ename, evalue: error.evalue, stack, callFrames }, {
        cell: (file) => {
          const record = this.#cells.get(file);
          if (record === undefined) return undefined;
          let lines = null;
          try {
            lines = transformCellWithLines(record.code, this.#transformOptions()).lines;
          } catch {
            // A cell that ran transforms again; if not, its lines go unmapped.
          }
          return { ...record, lines };
        },
        readFile: (file) => this.#host.readSource?.(file),
        kernelFiles: this.#host.kernelFiles,
      }, cell);
      error.traceback = traceback.lines;
      return traceback.payload as JsonObject;
    } catch (err) {
      this.#host.log(`structured traceback failed: ${err instanceof Error ? err.message : String(err)}`);
      return null;
    }
  }

  /** Remembers the cell under the name its script runs as. */
  #remember(name: string, cell: CellRecord): void {
    this.#cells.delete(name);
    this.#cells.set(name, cell);
    if (this.#cells.size > MAX_CELLS) this.#cells.delete(this.#cells.keys().next().value!);
  }

  async #evaluateCell(target: KernelTarget, cell: CellRecord, context: CellContext): Promise<EvaluateResult> {
    const code = cell.code;
    // Object-literal wrapping (Deno's evaluate_line_with_object_wrapping):
    // try `({ ... })` first and fall back to the code as written.
    // While debugging, cells carry the path JupyterLab gave them and keep a
    // line map, so breakpoints bind and frames point at the cell (#18).
    const debugging = this.#debugger?.started === true && target.debug !== undefined;
    // Otherwise each cell's script is named for its code, so a traceback
    // can tell which cell a frame is in (#322).
    const name = debugging && this.#debugger ? this.#debugger.pathFor(code) : cellName(code);
    this.#remember(name, cell);
    const transform = (source: string) =>
      debugging && this.#debugger
        ? this.#debugger.cellScript(code, source)
        : `${target.transform(source, this.#transformOptions())}\n//# sourceURL=${name}`;
    const wrapped = objectLiteralCandidate(code);
    if (wrapped !== null) {
      try {
        // BUNK-032: only a syntax error falls back; a runtime failure is the cell's.
        const result = await target.evaluate(transform(wrapped), context);
        if (result.exceptionDetails?.syntax !== true) return result;
      } catch (err) {
        if (!(err instanceof CellSyntaxError)) throw err;
      }
    }
    return target.evaluate(transform(code), context);
  }

  /** execute_request's user_expressions, each as its value's MIME bundle or the error it threw (#340). */
  async #userExpressions(target: KernelTarget, expressions: unknown): Promise<JsonObject> {
    const results: JsonObject = {};
    if (typeof expressions !== "object" || expressions === null) return results;
    for (const [name, expression] of Object.entries(expressions)) {
      results[name] = await this.#userExpression(target, String(expression));
    }
    return results;
  }

  async #userExpression(target: KernelTarget, expression: string): Promise<JsonObject> {
    try {
      // On their own lines, so a trailing line comment can't swallow the paren.
      const source = `(\n${expression}\n)`;
      const result = await target.evaluate(`${target.transform(source, this.#transformOptions())}\n//# sourceURL=$cdpk$user-expression.ts`);
      if (result.exceptionDetails) {
        const exception = result.exceptionDetails.exception;
        const described = exception
          ? await target.describeError(exception)
          : { name: "Error", message: result.exceptionDetails.text, stack: "" };
        return {
          status: "error",
          ename: described.name || "Error",
          evalue: described.message,
          traceback: (described.stack || `${described.name}: ${described.message}`).split("\n"),
        };
      }
      return { status: "ok", data: await target.format(result.result) as JsonObject, metadata: {} };
    } catch (err) {
      const ename = err instanceof CellSyntaxError ? "SyntaxError" : err instanceof Interrupted ? INTERRUPT_ENAME : "Error";
      const evalue = err instanceof Error ? err.message : String(err);
      return { status: "error", ename, evalue, traceback: [`${ename}: ${evalue}`] };
    }
  }

  /** BUNK-026: while `run` is in flight, target output belongs to it, not to the late-output hold. */
  async #asEvaluatingRequest<T>(run: () => Promise<T>): Promise<T> {
    this.#evaluatingRequests++;
    try {
      return await run();
    } finally {
      this.#evaluatingRequests--;
    }
  }

  #publishNotices(notices: CellNotice[], parent: JsonObject): void {
    for (const notice of notices) {
      this.#publish("stream", { name: "stderr", text: `${notice.text}\n` }, { parent, ...(notice.metadata ? { metadata: notice.metadata as JsonObject } : {}) });
    }
  }

  /**
   * BUNK-001, BUNK-004, BUNK-042: the pre-cell checkpoint, complete before the
   * cell's code is sent. Interrupted and RuntimeExited end the cell like an
   * eval failure; any other failure is logged and the cell runs unprotected.
   */
  async #beforeCell(target: KernelTarget, info: CellInfo): Promise<void> {
    this.#phase = CellPhase.PreCheckpoint;
    this.#interruptedBeforeRun = false;
    try {
      this.#publishNotices(await target.beforeCell!(info), this.#parent);
    } catch (err) {
      if (err instanceof Interrupted || err instanceof RuntimeExited) throw err;
      this.#log(`pre-cell checkpoint failed: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      this.#phase = CellPhase.Eval;
    }
  }

  /** BUNK-043: a failed post-cell checkpoint is logged; the cell's status stands. */
  async #afterCell(target: KernelTarget, info: CellInfo, status: "ok" | "error"): Promise<CellNotice[]> {
    this.#phase = CellPhase.PostCheckpoint;
    try {
      return await target.afterCell?.(info, status) ?? [];
    } catch (err) {
      this.#log(`post-cell checkpoint failed: ${err instanceof Error ? err.message : String(err)}`);
      return [];
    } finally {
      this.#phase = CellPhase.Idle;
    }
  }

  /** BUNK-026: a non-silent execute owns untagged output from before its pre-cell checkpoint to after its reply. */
  async #executeCounted(msg: KernelMessage, peer: string): Promise<void> {
    const nonSilent = msg.content.silent !== true;
    if (nonSilent) {
      this.#nonSilentExecutes++;
      this.#lastNonSilentParent = msg.header;
    }
    try {
      await this.#execute(msg, peer);
    } finally {
      if (nonSilent) this.#nonSilentExecutes--;
    }
  }

  async #execute(msg: KernelMessage, peer: string): Promise<void> {
    const parent = msg.header;
    if (this.#aborting) {
      // Queued behind a failed cell: not run, not counted (#123).
      this.#status("busy", parent);
      this.#reply("shell", peer, msg, "execute_reply", { status: "aborted" });
      this.#status("idle", parent);
      return;
    }
    const code = String(msg.content.code ?? "");
    const silent = msg.content.silent === true;
    if (!silent && msg.content.store_history !== false) {
      this.#executionCount++;
      this.#history.push({ line: this.#executionCount, input: code });
    }
    const count = this.#executionCount;
    const seq = ++this.#cellSeq;
    const executionCount = silent || msg.content.store_history === false ? null : count;
    this.#cellParents.set(seq, { parent, executionCount });
    if (this.#cellParents.size > LATE_PARENTS_KEEP) this.#cellParents.delete(this.#cellParents.keys().next().value!);
    this.#unreplied.add(seq);
    this.#parent = parent;
    this.#allowStdin = msg.content.allow_stdin === true;
    this.#status("busy", parent);
    // Silent requests broadcast nothing on iopub but status (#124).
    if (!silent) this.#publish("execute_input", { code, execution_count: count });
    if (this.#projectWarning !== null) {
      // Shown once, in the first cell, where the user will see it.
      this.#publish("stream", { name: "stderr", text: `[cdp-kernel] ${this.#projectWarning}\n` });
      this.#projectWarning = null;
    }
    if (!silent) this.#publishLate();

    let error: ErrorContent | null = null;
    let userExpressions: JsonObject = {};
    // nteract's structured traceback, sent as the error message's metadata (#322).
    let structured: JsonObject | null = null;
    let target: KernelTarget | null = null;
    // BUNK-001: only a cell with an execution count is checkpointed.
    let checkpointCell: CellInfo | null = null;
    // BUNK-042: false for a cell that never reached the runtime; it is not a failed cell.
    let evaluated = false;
    let afterNotices: CellNotice[] = [];
    this.#running++;
    this.#cellRunning = true;
    try {
      target = await this.#targetForCell();
      if (target.notice !== undefined && this.#noticeShownFor !== target) {
        // Once per target, in the first cell it runs.
        this.#noticeShownFor = target;
        this.#publish("stream", { name: "stderr", text: `${target.notice}\n` });
      }
      if (!silent && this.#resetPending !== null) {
        const notice = restoreNotice(this.#runtime, this.#resetPending.reason, target.restored);
        this.#resetPending = null;
        this.#publishNotices([notice], parent);
      }
      const cell: CellRecord = {
        code,
        executionCount,
        cellId: typeof msg.metadata.cellId === "string" ? msg.metadata.cellId : null,
      };
      if (executionCount !== null && target.beforeCell !== undefined) {
        checkpointCell = { seq, executionCount };
        await this.#beforeCell(target, checkpointCell);
        if (this.#interruptedBeforeRun) throw new Interrupted("interrupted before the cell ran");
      }
      evaluated = true;
      const result = await this.#evaluateCell(target, cell, { cell: seq, executionCount });
      // It ran, so its declarations exist, even if it threw part way.
      this.#types?.addCell(code);
      if (result.exceptionDetails) {
        const exception = result.exceptionDetails.exception;
        const described = exception
          ? await target.describeError(exception)
          : { name: "Error", message: result.exceptionDetails.text, stack: "" };
        error = {
          ename: described.name || "Error",
          evalue: described.message,
          traceback: (described.stack || `${described.name}: ${described.message}`).split("\n"),
        };
        structured = this.#structuredTraceback(error, described.stack, result.exceptionDetails.stackTrace?.callFrames, cell);
      } else if (!silent && result.result.type !== "undefined") {
        const shown = await target.broadcastResult(count, result.result);
        if (shown !== undefined && "error" in shown) error = { ename: shown.error.ename, evalue: shown.error.evalue, traceback: shown.error.traceback };
      }
      // As in ipykernel: only after a cell that succeeded (#340).
      if (!result.exceptionDetails) userExpressions = await this.#userExpressions(target, msg.content.user_expressions);
      await target.flush();
    } catch (err) {
      if (err instanceof CellSyntaxError) {
        evaluated = false;
        // Deno reports these as an opaque "Execution failed".
        error = { ename: "SyntaxError", evalue: err.message, traceback: [`SyntaxError: ${err.message}`] };
      } else if (err instanceof RuntimeExited) {
        error = { ename: RUNTIME_EXITED_ENAME, evalue: err.message, traceback: [err.message] };
      } else if (err instanceof Interrupted) {
        error = { ename: INTERRUPT_ENAME, evalue: "Execution interrupted", traceback: ["Execution interrupted"] };
        await this.#target?.flush().catch(() => {});
      } else {
        const message = err instanceof Error ? err.message : String(err);
        error = { ename: "KernelError", evalue: message, traceback: [message] };
        await this.#target?.flush().catch((flushErr) => this.#log(`flush after a failed cell: ${flushErr}`));
      }
    } finally {
      this.#running--;
      this.#cellRunning = false;
      this.#phase = CellPhase.Idle;
    }
    // BUNK-002, BUNK-043: the cell keeps its status whatever happens to its post-cell checkpoint.
    if (checkpointCell !== null && evaluated && target !== null && this.#target === target) {
      afterNotices = await this.#afterCell(target, checkpointCell, error ? "error" : "ok");
    }
    // The result and error are shown: nothing refers to them any more (#286).
    await this.#target?.releaseResults?.();

    if (error) {
      if (!silent && msg.content.stop_on_error !== false) {
        // Abort what was queued behind this cell (JupyterLab's Run All sends
        // every cell at once), but nothing sent after the client sees the
        // error. A macrotask first lets bytes already received be parsed.
        // Shell messages are queued as they're read, so by then each is.
        await new Promise((r) => setTimeout(r, 0));
        this.#abortThrough = this.#shellReceived + this.#channels.shellQueued();
        for (const queued of this.#mainShell.items) queued.abort = true;
      }
      // With its parent: a subshell's comm handler may have taken #parent
      // since the cell ended (#417).
      this.#unreplied.delete(seq);
      this.#publish("error", error, { parent, ...(structured ? { metadata: { [TRACEBACK_MIME]: structured } } : {}) });
      this.#publishNotices(afterNotices, parent);
      this.#reply("shell", peer, msg, "execute_reply", { status: "error", execution_count: count, ...error });
    } else {
      this.#unreplied.delete(seq);
      this.#publishNotices(afterNotices, parent);
      this.#reply("shell", peer, msg, "execute_reply", {
        status: "ok",
        execution_count: count,
        payload: [],
        user_expressions: userExpressions,
      });
    }
    this.#status("idle", parent);
  }
}
