/** The parts of globalThis.__cdpk the evaluator calls. */
export interface EvaluatorShim {
  broadcastResult(
    executionCount: number,
    value: unknown,
    options?: { reportError?: boolean },
  ): void | { error?: unknown } | Promise<void | { error?: unknown }>;
  /** Bun: the AsyncLocalStorage whose store is the running cell's token (BUNK-030). */
  cellContext?: { run<T>(token: object, fn: () => T): T };
  /** Bun: marks the cell as running; the promise rejects if an uncaught error fails it (BUNK-030). */
  beginCell?(token: { cell: unknown; executionCount: unknown }): Promise<never>;
  /** Bun: ends the cell if it is still the running one; without a token, after an abort (BUNK-038). */
  endCell?(token?: object): void;
  isCellActive?(token: object): boolean;
  /** Bun: stderr text for a cell that already finished (BUNK-026). */
  lateOutput?(cell: unknown, name: "stdout" | "stderr", text: string): void;
  describeError(value: unknown): string;
  commDispatch(msgType: string, content: object, metadata: object, buffers64: string[], ownSignal?: boolean): Promise<unknown>;
  barrier(): number;
  /** inspect_request's text for a dotted path, or null (#10). */
  inspectPath(path: string, detail: number): string | null;
  /** Resolves a dotted path without running getters; see introspect.mjs. */
  resolvePath?(path: string): import("./introspect.mjs").Resolved;
  /** Bun: stderr text for a diagnostic the runtime itself logs. */
  logError?(text: string): void;
  /** Bun: takes a checkpoint of the user bindings (BUNK-001). */
  checkpoint?(request: EvaluatorRequest): { bindings: unknown[]; binary: Uint8Array } | Promise<{ bindings: unknown[]; binary: Uint8Array }>;
  /** Bun: restores bindings from a checkpoint's copies (BUNK-019). */
  restore?(request: EvaluatorRequest): { [key: string]: unknown } | Promise<{ [key: string]: unknown }>;
  /** Bun: settles the pending `jupyter.rollback`/`checkpoints` call the host answers. */
  callReply?(request: EvaluatorRequest): void;
  /** A new jupyter.signal, as a cell starts (#421). */
  startCell?(): void;
  /** Aborts the running cell's and comm handlers' jupyter.signal, after an interrupt (#418). */
  abortSignal?(cellRunning?: boolean): void;
}

/** A request from the host: an `op` plus its parameters. */
export interface EvaluatorRequest {
  op: string;
  [key: string]: unknown;
}

/** `callReply` resolves to undefined at runtime: a request with no id gets no reply. */
export type Handler = (request: EvaluatorRequest) => Promise<{ [key: string]: unknown }>;

export const EVAL_NAMES_TAG: string;

export function propertyNames(value: unknown): string[];
export function createHandler(shim: EvaluatorShim, evaluate?: (code: string) => unknown): Handler;
