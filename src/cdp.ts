// A small Chrome DevTools Protocol client over the runtime's --inspect
// WebSocket. Uses the global WebSocket (Node 22+, Deno, Bun).

export type CdpParams = { [key: string]: unknown };

export interface RemoteObject {
  type: string;
  subtype?: string;
  className?: string;
  value?: unknown;
  unserializableValue?: string;
  description?: string;
  objectId?: string;
}

export interface ExceptionDetails {
  text: string;
  lineNumber: number;
  columnNumber: number;
  exception?: RemoteObject;
  /** True only for a compile-time SyntaxError (BUNK-032). */
  syntax?: boolean;
  /** Where it was thrown, with each script's URL (#322). */
  stackTrace?: { callFrames: { functionName: string; url: string; lineNumber: number; columnNumber: number }[] };
}

export interface EvaluateResult {
  result: RemoteObject;
  exceptionDetails?: ExceptionDetails;
}

interface CdpResponse {
  id: number;
  result?: CdpParams;
  error?: { code: number; message: string };
}

interface CdpEvent {
  method: string;
  params: CdpParams;
}

export class CdpError extends Error {
  readonly code: number;
  constructor(method: string, code: number, message: string) {
    super(`${method}: ${message} (${code})`);
    this.code = code;
  }
}

/** Thrown into a pending call when the caller abandons it (interrupt). */
export class CdpAbandoned extends Error {}

type Pending = {
  method: string;
  sent: number;
  resolve: (result: CdpParams) => void;
  reject: (err: Error) => void;
};

function isResponse(msg: unknown): msg is CdpResponse {
  return typeof msg === "object" && msg !== null && typeof (msg as CdpResponse).id === "number";
}

function isEvent(msg: unknown): msg is CdpEvent {
  return typeof msg === "object" && msg !== null && typeof (msg as CdpEvent).method === "string";
}

export class CdpSession {
  #ws: WebSocket;
  #nextId = 0;
  #pending = new Map<number, Pending>();
  #listeners = new Map<string, ((params: CdpParams) => void)[]>();
  #closeListeners: (() => void)[] = [];
  #closed = false;

  private constructor(ws: WebSocket) {
    this.#ws = ws;
    ws.addEventListener("message", (event) => {
      let msg: unknown;
      try {
        msg = JSON.parse(String(event.data));
      } catch {
        // Not CDP: the session can't be trusted to answer, but one bad frame
        // mustn't throw out of the listener and end the kernel (#337).
        this.#closeBroken("CDP connection closed: the runtime sent a frame that isn't JSON");
        return;
      }
      if (isResponse(msg)) {
        const pending = this.#pending.get(msg.id);
        if (!pending) return;
        this.#pending.delete(msg.id);
        if (msg.error) {
          pending.reject(new CdpError(pending.method, msg.error.code, msg.error.message));
        } else {
          pending.resolve(msg.result ?? {});
        }
      } else if (isEvent(msg)) {
        for (const listener of this.#listeners.get(msg.method) ?? []) listener(msg.params);
      }
    });
    ws.addEventListener("close", () => this.#closedWith("CDP connection closed"));
  }

  /** Fails what's in flight, and tells the close listeners, once. */
  #closedWith(reason: string): void {
    for (const pending of this.#pending.values()) {
      pending.reject(new Error(reason));
    }
    this.#pending.clear();
    if (this.#closed) return;
    this.#closed = true;
    for (const listener of this.#closeListeners) listener();
  }

  /** Without waiting for the close handshake. */
  #closeBroken(reason: string): void {
    this.#closedWith(reason);
    this.#ws.close();
  }

  /** Called once, when the session closes for any reason. */
  onClose(listener: () => void): void {
    this.#closeListeners.push(listener);
  }

  static async connect(url: string): Promise<CdpSession> {
    const ws = new WebSocket(url);
    await new Promise<void>((resolve, reject) => {
      ws.addEventListener("open", () => resolve(), { once: true });
      ws.addEventListener("error", () => reject(new Error(`cannot connect to ${url}`)), { once: true });
    });
    return new CdpSession(ws);
  }

  on(method: string, listener: (params: CdpParams) => void): void {
    const list = this.#listeners.get(method) ?? [];
    list.push(listener);
    this.#listeners.set(method, list);
  }

  send(method: string, params: CdpParams = {}): Promise<CdpParams> {
    // send() on a closing or closed socket drops the frame silently, so
    // nothing would ever settle the call (#133).
    if (this.#ws.readyState !== WebSocket.OPEN) return Promise.reject(new Error("CDP connection closed"));
    const id = ++this.#nextId;
    return new Promise((resolve, reject) => {
      this.#pending.set(id, { method, sent: Date.now(), resolve, reject });
      this.#ws.send(JSON.stringify({ id, method, params }));
    });
  }

  /** In-flight calls, oldest first, with how long each has waited: for a state dump (#237). */
  pendingCalls(): string[] {
    const now = Date.now();
    return [...this.#pending.values()].map((p) => `${p.method} (${now - p.sent} ms)`);
  }

  /** Reject every in-flight call; their late responses are then ignored. */
  abandonPending(): void {
    for (const pending of this.#pending.values()) {
      pending.reject(new CdpAbandoned(`${pending.method} abandoned`));
    }
    this.#pending.clear();
  }

  close(): void {
    this.#ws.close();
  }
}

export function isRecord(value: unknown): value is CdpParams {
  return typeof value === "object" && value !== null;
}

export function isRemoteObject(value: unknown): value is RemoteObject {
  return isRecord(value) && typeof value.type === "string";
}

/**
 * A Runtime.evaluate-shaped reply, checked: a value, or exceptionDetails.
 * The Bun and workerd drivers send no `result` with a thrown exception.
 */
export function asEvaluateResult(raw: CdpParams): EvaluateResult {
  const details = raw.exceptionDetails;
  if (details !== undefined ? !isRecord(details) || typeof details.text !== "string" : !isRemoteObject(raw.result)) {
    throw new Error(`the target sent a malformed evaluate result: ${JSON.stringify(raw).slice(0, 200)}`);
  }
  const result = isRemoteObject(raw.result) ? raw.result : { type: "undefined" };
  return details === undefined ? { result } : { result, exceptionDetails: details as unknown as ExceptionDetails };
}
