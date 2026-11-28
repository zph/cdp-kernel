// Entry module for the target runtime. The kernel host launches
//   node --inspect=127.0.0.1:0 runtime/bootstrap.mjs
//   deno run -A --inspect=127.0.0.1:0 runtime/bootstrap.mjs
// then drives it over CDP. Everything the host needs from inside the
// runtime lives on globalThis.__cdpk; output to the host goes over plain
// stdout/stderr, with messages as records on stdout (see send below).
// Bun is launched as `bun runtime/bootstrap.mjs` and driven over a pipe
// instead; see bun-channel.mjs.
//
// Plain JavaScript on purpose: the same file must load unmodified in Node,
// Deno and Bun.

import { AsyncLocalStorage } from "node:async_hooks";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createJupyter, denoJupyterNamespace } from "./display.mjs";
import { describeValue, inspectPath, resolvePath } from "./introspect.mjs";
import { STDERR_FD, STDOUT_FD } from "./bun-channel.mjs";
import { Array, Atomics, Buffer, Error, Int32Array, JSON, Math, Number, Object, Promise, SharedArrayBuffer, String, TextDecoder, URL, Uint8Array, setImmediate, setTimeout, atob, btoa, process } from "./primordials.mjs"; // BUNK-035

// DENOC-020, N11: the host's settings for the Deno-compatible Bun runtime arrive as one argv value. They are
// read and removed first, so process.argv is [execPath, bootstrapPath] for the rest of the runtime's life.
const CDPK_CONFIG_ARG = "--cdpk-config";
const cdpkConfig = takeCdpkConfig();
function takeCdpkConfig() {
  const at = process.argv.indexOf(CDPK_CONFIG_ARG);
  if (at === -1) return null;
  const value = process.argv[at + 1];
  if (value === undefined) throw new Error(`${CDPK_CONFIG_ARG} needs a value`);
  process.argv.splice(at, 2);
  return JSON.parse(Buffer.from(value, "base64url").toString("utf8"));
}

const isDeno = typeof globalThis.Deno?.version?.deno === "string";
const isBun = typeof globalThis.Bun?.version === "string";
const ENC = new TextEncoder();
// Captured at load: a cell can patch Bun's and node:fs's members (BUNK-035).
const bunVersion = isBun ? Bun.version : null;
const bunResolveSync = isBun ? Bun.resolveSync.bind(Bun) : null;
/** BUNK-035: the most characters of text in one fd 3 stream frame, so no frame passes the host's line limit. */
const STREAM_FRAME_MAX_CHARS = 2 ** 20;
const HIGH_SURROGATE_MIN = 0xd800;
const HIGH_SURROGATE_MAX = 0xdbff;
const HASH_RADIX = 16;
const SECOND_HASH_SEED = 0x9e3779b1;
/** The `(a/b, c/d){` that opens the property list in bun:jsc describe() of an object; `{}` right after means no named property. */
const DESCRIBE_PROPERTY_LIST = /\(\d+\/\d+, \d+\/\d+\)\{/;
const DESCRIBE_EMPTY_LIST_END = "}";

/** Fails closed: a describe() text of an unknown format counts as having named properties (BUNK-007). */
function describeHasNamedProperties(text) {
  const match = DESCRIBE_PROPERTY_LIST.exec(text);
  return match === null || text[match.index + match[0].length] !== DESCRIBE_EMPTY_LIST_END;
}
/** Tests only (host `restore` op): die, or never answer, before restoring. */
const TEST_HOOK_EXIT = "exit";
const TEST_HOOK_HANG = "hang";
/** Tests only (host `checkpoint` op): the first runtime-side step after ckptStart. */
const CHECKPOINT_EXIT_CODE = 1;
// BUNK-018: exit code when Bun's runtime fails before it is ready.
const STARTUP_FAILURE_EXIT_CODE = 70;

// Bun's fd 3 writer (null until the channel starts), the marker nonce the host
// sends in `hello` (BUNK-027), and the messages sent before it (queued, so no
// marker goes out without a nonce). Declared before platform() below, which can
// already run console.log through emitStream.
let channelWrite = null;
let runtimeReady = false; // set once the Bun channel has sent `ready`; before that an error is a failed start
let writeAllFd = null; // bun-channel.mjs's writeAll, once syncBunOutput has loaded it
let markerNonce = null;
const queuedBodies = [];
const STREAM_NAMES = ["stdout", "stderr"];
// BUNK-025/028: one decoder per stream holds the start of a character split across writes. `owner` is the
// cell token that wrote the held bytes, so a character split across a cell boundary goes to its writer.
const streamDecoders = {
  stdout: { decoder: new TextDecoder("utf-8"), owner: undefined },
  stderr: { decoder: new TextDecoder("utf-8"), owner: undefined },
};
// BUNK-030/031/038: which cell's code is running (an AsyncLocalStorage store is that cell's token), the
// token of the cell the host awaits, and the last cell that ran, for errors with no context.
const cellContext = new AsyncLocalStorage();
let activeToken = null;
let lastCell;
let failActiveCell = null;

const cwd = isDeno ? Deno.cwd() : process.cwd();
// pathToFileURL, not string concatenation: a directory name containing
// "#", "?" or "%" would otherwise cut the path short or turn into a query,
// breaking relative imports and import.meta (#22). It also handles Windows
// drive letters.
const cwdUrl = pathToFileURL(cwd.endsWith("/") ? cwd : cwd + "/");
// Stand-in referrer for cell code, like Deno's ./$deno$jupyter_repl.mts.
const replUrl = new URL("$cdpk$repl.mjs", cwdUrl);

const { inspect, inspectPlain, readFile, writeOut, writeErr, readStdin } = await platform();

function base64(bytes) {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

// --- Output ordering ----------------------------------------------------
// stdout/stderr reach the host over pipes, and so do messages: as records
// on stdout on Node and Deno, over Bun's channel on Bun. Every message has
// a number; stderr gets a gated marker ("m") with it, and stdout the record
// (Bun: a gated marker on both pipes). The host holds the message until
// both pipes have reached that number, and holds later pipe output until
// the message has gone out.
let barrierSeq = 0;
function barrier(gated = false) {
  const n = ++barrierSeq;
  const marker = markerNonce === null
    ? `\x1b[cdpk:${n}${gated ? "m" : ""}]\x1b`
    : `\x1b[cdpk:${markerNonce}:${n}${gated ? "m" : ""}]\x1b`;
  writeOut(marker);
  writeErr(marker);
  return n;
}

// Node and Deno: messages were a CDP binding's events, but an event just
// before an evaluate's reply delays the reply ~40 ms (#271). A record is
// the message's JSON, which holds no raw ESC, between "\x1b[cdpk:<" and
// "\x1b]". Cells can call this too; the host drops what isn't a message
// (#122).
let attached = false;
function sendRecord(text) {
  text = String(text);
  if (attached && !text.includes("\x1b")) writeOut(`\x1b[cdpk:<${text}\x1b]`);
}
Object.defineProperty(globalThis, "__cdpk_send", { value: isBun ? filteredSend : sendRecord, enumerable: false, writable: true, configurable: true });

// BUNK-027: the nonce on each barrier-carrying frame tells the host the runtime sent it.
function sendBunBody(body) {
  channelWrite(`{"barrier":${barrier(true)},"nonce":"${markerNonce}",${body.slice(1)}`);
}

// BUNK-027: until the host's hello sets the nonce, a message waits here. Only
// the first hello counts. Reached through createHandler's private shim, never
// through globalThis.__cdpk on Bun.
function hello(nonce) {
  if (markerNonce !== null) return;
  markerNonce = String(nonce);
  for (const body of queuedBodies.splice(0)) sendBunBody(body);
}

// BUNK-028: pieces, not one frame, so a huge write stays under the host's line limit.
function sendStreamText(name, text, lateCell, owned = false) {
  for (let at = 0; at < text.length;) {
    let end = Math.min(at + STREAM_FRAME_MAX_CHARS, text.length);
    const last = text.charCodeAt(end - 1);
    // Keep a surrogate pair whole: a lone half would not survive the JSON round trip as text.
    if (end < text.length && last >= HIGH_SURROGATE_MIN && last <= HIGH_SURROGATE_MAX) end--;
    const piece = text.slice(at, end);
    send(lateCell === undefined ? { kind: "stream", name, text: piece, ...(owned ? { owned: true } : {}) } : { kind: "late", cell: lateCell, name, text: piece });
    at = end;
  }
}

// BUNK-026: text from a cell that is not the active one is late output, named for its cell.
function sendOwnedText(name, text, token) {
  if (text === "") return;
  if (token !== undefined && token !== activeToken) sendStreamText(name, text, token.cell);
  else sendStreamText(name, text, undefined, token !== undefined);
}

function emitStream(name, chunk, encoding) {
  const bytes = typeof chunk === "string" ? Buffer.from(chunk, encoding) : chunk;
  if (channelWrite === null) {
    writeAllFd(name === "stdout" ? STDOUT_FD : STDERR_FD, bytes);
    return;
  }
  const held = streamDecoders[name];
  const token = cellContext.getStore();
  if (held.owner !== token) {
    // A sequence the previous writer left unfinished is emitted (as U+FFFD) for that writer.
    sendOwnedText(name, held.decoder.decode(), held.owner);
    held.owner = token;
  }
  sendOwnedText(name, held.decoder.decode(bytes, { stream: true }), token);
}

// Cells reach the channel only through this filter (design 2.3). Only iopub and
// input_request pass, without a barrier or binary of their own.
function filteredSend(payload) {
  let message;
  try {
    message = JSON.parse(payload);
  } catch {
    message = null;
  }
  if (message?.kind !== "iopub" && message?.kind !== "input_request") {
    writeErr(`[cdp-kernel] __cdpk_send dropped a payload that is not an iopub or input_request message\n`);
    return;
  }
  delete message.barrier;
  delete message.binary;
  delete message.nonce;
  send(message);
}

function send(payload) {
  if (isBun ? channelWrite === null : !attached) return; // host not attached yet
  // Serialize before writing the marker: if the payload can't be
  // serialized (a BigInt, a cycle), the error reaches the cell without a
  // gated marker the host would wait on forever (#129). `payload` always
  // has a `kind`, so `body` is never "{}".
  const body = JSON.stringify(payload);
  if (isBun) {
    if (markerNonce === null) queuedBodies.push(body);
    else sendBunBody(body);
    return;
  }
  const n = ++barrierSeq;
  writeErr(`\x1b[cdpk:${n}m]\x1b`);
  sendRecord(`{"barrier":${n},${body.slice(1)}`);
}

// Read once, so a cell that changes the environment can't change it (#531).
const kernelVersion = cdpkConfig !== null ? cdpkConfig.version : isDeno ? Deno.env.get("CDPK_VERSION") : process.env.CDPK_VERSION;

// BUNK-012/016: a rollback or listing is a `call` frame to the host; its callReply settles the entry.
const pendingCalls = new Map();
let nextCallId = 0;
const CALL_ROLLBACK = "rollback";
const CALL_REBASE = "rebase";
const ROLLBACK_OUTSIDE_CELL = "jupyter.rollback() can only be called from a running cell";
const EMPTY_BINARY = new Uint8Array(0);
// Set once the checkpointer exists, right before the channel starts (Bun only).
let checkpointer = null;

/**
 * BUNK-012..016: `jupyter.rollback()` and `jupyter.checkpoints()`. A rollback needs the running cell's own
 * token, so a timer left by an earlier cell cannot roll back with another cell's skip list.
 */
async function checkpointCall(op, options) {
  const token = op === CALL_ROLLBACK ? cellContext.getStore() : null;
  if (op === CALL_ROLLBACK && (token === undefined || token !== activeToken || token.executionCount == null)) {
    throw new Error(ROLLBACK_OUTSIDE_CELL);
  }
  const to = options?.to ?? null;
  const keep = options?.keep ?? [];
  if (to !== null && !Number.isInteger(to)) throw new TypeError("rollback: `to` must be an execution count");
  if (!Array.isArray(keep) || keep.some((name) => typeof name !== "string")) throw new TypeError("rollback: `keep` must be a list of names");
  const call = ++nextCallId;
  const answered = new Promise((resolve) => pendingCalls.set(call, resolve));
  channelWrite(JSON.stringify({ kind: "call", call, op, to, keep, skip: token?.names ?? [], nonce: markerNonce }));
  const reply = await answered;
  if (!reply.ok) throw new Error(reply.message);
  if (op !== CALL_ROLLBACK) return reply.payload.checkpoints;
  const { count, ...payload } = reply.payload;
  const result = checkpointer.applyRestore(payload, reply.binary ?? EMPTY_BINARY, { atomic: true, declared: token.names, keep });
  await rebaseCheckpoint(token.executionCount);
  return { from: { count, phase: "pre" }, restored: result.restored, removed: result.removed, cleared: result.cleared, blocked: result.blocked, referenceOnly: result.referenceOnly, kept: result.kept, lost: result.lost.map((l) => l.name) };
}

/** BUNK-012: the host replaces the calling cell's pre-cell checkpoint with one of the restored bindings. */
async function rebaseCheckpoint(count) {
  const call = ++nextCallId;
  const answered = new Promise((resolve) => pendingCalls.set(call, resolve));
  channelWrite(JSON.stringify({ kind: "call", call, op: CALL_REBASE, count, nonce: markerNonce }));
  const reply = await answered;
  if (!reply.ok) writeErr(`[cdp-kernel] rolled back, but the checkpoint before cell [${count}] was not replaced: ${reply.message}\n`);
}

const jupyter = createJupyter({
  checkpointCall: isBun ? checkpointCall : undefined,
  inspect: (value) => inspect(value),
  // jupyter.params (#456): the kernel's environment reaches the target.
  params: () => (isDeno ? Deno.env.get("GANYMEDE_PARAMS") : process.env.GANYMEDE_PARAMS),
  // jupyter.version and jupyter.runtime (#531): the version rides in the
  // environment like params; the runtime tells its own name and version.
  version: () => kernelVersion,
  runtime: () =>
    isDeno
      ? { name: "deno", version: Deno.version.deno }
      : isBun
      ? { name: "bun", version: bunVersion }
      : { name: "node", version: process.versions.node },
  base64,
  readFile,
  send(msgType, content, metadata, buffers) {
    send({ kind: "iopub", msg_type: msgType, content, metadata, buffers: buffers.map(base64) });
  },
  // Synchronous like Deno's op_jupyter_input: ask the host, then block on
  // stdin for its JSON-line reply.
  input(prompt, password) {
    send({ kind: "input_request", prompt, password });
    const line = readInputReply();
    if (line === null) return null;
    const reply = JSON.parse(line);
    if (reply.interrupted === true) {
      // Interrupted while waiting for the answer: unwind the cell, as
      // KeyboardInterrupt does in Python's input() (#121). The host
      // doesn't interrupt the target then, so abort jupyter.signal here.
      jupyter.abortSignal(reply.cell !== false);
      const err = new Error("Execution interrupted");
      err.name = "Interrupted";
      throw err;
    }
    return typeof reply.value === "string" ? reply.value : null;
  },
});

// --- Module loading -------------------------------------------------------
function resolveRelative(specifier) {
  return /^\.{0,2}\//.test(specifier) ? new URL(specifier, replUrl).href : specifier;
}

if (!isDeno && !isBun) {
  // Deno resolves npm:/jsr: natively; Node gets a resolve hook that adds
  // them and re-parents cell imports to the notebook's directory.
  const { installNodeResolveHooks } = await import("./node-hooks.mjs");
  installNodeResolveHooks({ shimUrl: import.meta.url, replUrl: replUrl.href });
}

// In a Deno project (#13), Deno's own resolution (import map, npm:, jsr:)
// goes first, as in `deno jupyter`. A bare package it can't place, because
// package.json dependencies resolve relative to *this* module rather than
// the notebook, is retried from the project's node_modules.
const inDenoProject = isDeno && Deno.env.get("CDPK_DENO_PROJECT") === "1";
const { resolveFromNodeModules } = inDenoProject ? await import("./node-modules-resolve.mjs") : {};

function isResolutionError(err, specifier) {
  return err instanceof TypeError && err.message.includes(`"${specifier}"`);
}

async function denoImport(specifier, options) {
  const resolved = resolveRelative(specifier);
  try {
    return await import(resolved, options);
  } catch (err) {
    const fromNodeModules = resolveFromNodeModules && isResolutionError(err, specifier)
      ? resolveFromNodeModules(specifier, cwd)
      : null;
    if (fromNodeModules === null) throw err;
    return await import(fromNodeModules, options);
  }
}

// Bun has neither npm: nor jsr:, and would resolve a bare name from this
// file's directory. npm:/jsr: install into a per-user cache as on Node
// (with `bun add`); anything else bare resolves from the notebook's
// directory, so its node_modules, or Bun's auto-install, supplies it.
const packages = isBun ? await import("./node-hooks.mjs") : null;

function bunResolve(specifier) {
  let pkg = null;
  if (specifier.startsWith("npm:")) pkg = packages.parsePackageSpecifier(specifier.slice(4));
  else if (specifier.startsWith("jsr:")) pkg = packages.jsrToNpm(specifier.slice(4));
  if (pkg) {
    const { dir, alias } = packages.ensureInstalled(pkg, "bun", { lockFile: packages.findLockFile(cwd) });
    return bunResolveSync(alias + pkg.subpath, dir);
  }
  // Relative, absolute, or a URL scheme such as node:, bun: or file:.
  if (/^(?:\.{0,2}\/|[a-z][a-z0-9+.-]*:)/i.test(specifier)) return resolveRelative(specifier);
  return bunResolveSync(specifier, cwd);
}

// DENOC-001..007: set once the Bun compat runtime installs its loader (below); cells then import through it.
let compatLoader = null;
const SPECIFIER_WITH_SCHEME_OR_PATH = /^(?:\.{0,2}\/|[a-z][a-z0-9+.-]*:)/i;

async function compatImport(specifier, options) {
  const target = await compatLoader.prepare(specifier, replUrl.href, { signal: jupyter.namespace.signal });
  // An unmapped bare specifier comes back unchanged: Bun resolves it from the notebook's directory, as before.
  const resolved = target === specifier && !SPECIFIER_WITH_SCHEME_OR_PATH.test(target) ? bunResolveSync(target, cwd) : target;
  return import(resolved, options);
}

// The inspector holds a promise it awaits (callFunctionOn with awaitPromise)
// only weakly until its then-callback runs, so a GC after the promise
// settles but before that callback fails the call with "Promise was
// collected" (#55). hold() keeps the promise until a macrotask after it
// settles, by which time the inspector's callback has run.
const held = new Set();
function hold(value) {
  const promise = Promise.resolve(value);
  held.add(promise);
  const release = () => setTimeout(() => held.delete(promise), 0);
  promise.then(release, release);
  return promise;
}

// Yields one macrotask. Code the inspector dispatches calls this, and Node
// and Deno dispatch a message that arrives while JavaScript runs from a V8
// interrupt, which can land inside their timer code. A setTimeout there can
// create a timer list while the timer heap is mid-update, and the heap then
// loses it: every later setTimeout of that duration never fires (#237).
// setImmediate only appends to a linked list.
const yieldTask = () => new Promise((resolve) => setImmediate(resolve));

// Adds the cause to an error from a Deno member the --deno-compat shim
// lacks (#172); the identity everywhere else.
let explainError = (text) => text;

const cdpk = {
  // The host calls this once it reads message records (Node and Deno).
  attach: () => void (attached = true),
  // Cell code awaits this first; see PRELUDE in src/transform.ts.
  tick: yieldTask,
  // Node: the resolve hook re-parents these imports. Deno would resolve
  // relative paths against this file, so denoImport does it here.
  import: (specifier, options) =>
    isDeno
      ? denoImport(specifier, options)
      : isBun
      ? compatLoader !== null
        ? compatImport(specifier, options)
        : import(bunResolve(specifier), options)
      : import(specifier, options),
  meta: {
    url: replUrl.href,
    dirname: cwd,
    filename: fileURLToPath(replUrl),
    resolve: (specifier) => new URL(specifier, replUrl).href,
  },
  barrier: () => barrier(),
  hello,
  hold,
  // inspect_request (#10). CDP targets find the value with
  // throwOnSideEffect and describe it here; Bun resolves the path here
  // too, by descriptor, so nothing runs.
  describeForInspect: (value, detail) => describeValue(value, { inspect: inspectPlain, detail }),
  inspectPath: (path, detail) => inspectPath(path, { inspect: inspectPlain, detail }),
  resolvePath,
  broadcastResult: jupyter.broadcastResult,
  // execute_request's user_expressions (#340).
  formatJson: async (value) => JSON.stringify(await jupyter.namespace.format(value)),
  // jupyter.signal (#418, #421): a new one as each cell starts; the host
  // aborts the running ones on interrupt.
  startCell: jupyter.startCell,
  abortSignal: jupyter.abortSignal,
  // The debugger's rich variable viewer (#18), synchronously: it runs while
  // the target is paused. A value whose $display is async shows as text.
  richBundle(value) {
    const bundle = jupyter.formatNow(value);
    return JSON.stringify(typeof bundle?.then === "function" ? { "text/plain": inspectPlain(value) } : bundle);
  },
  // Frontend comm messages (#9), from the host's shell channel. Handlers
  // run after one macrotask, like cells, so interrupt can reach them.
  async commDispatch(msgType, content, metadata, buffers64, ownSignal) {
    await yieldTask();
    const buffers = buffers64.map((b) => Uint8Array.from(atob(b), (c) => c.charCodeAt(0)));
    return await jupyter.commDispatch(msgType, content, metadata, buffers, ownSignal);
  },
  // The same, for a message the host wrote to stdin (Node and Deno). A
  // value passed as a CDP call argument is compiled as source, and V8's
  // compilation cache keeps that source until the heap nears its limit, so
  // each message's data would stay in memory (#287). Read before the first
  // await, so messages are taken in the order the host wrote them.
  commDispatchFromStdin() {
    const dispatch = () => {
      const { msgType, content, metadata, buffers, ownSignal } = readCommRecord();
      return cdpk.commDispatch(msgType, content, metadata, buffers, ownSignal === true);
    };
    // Node's inspector can run this call in the middle of a blocking stdin
    // read, e.g. a prompt's, when the message came on a kernel subshell
    // (#417): reading then would take bytes from the middle of that read.
    if (stdinReading) {
      const resumed = new Promise((resolve) => afterStdinRead.push(resolve));
      // A read is synchronous, so by the next task it has ended. If the flag
      // is still set, an interrupt terminated the read before its finally.
      yieldTask().then(() => {
        if (stdinReading) endStdinRead();
      });
      return resumed.then(dispatch);
    }
    return dispatch();
  },
  describeError(value) {
    if (value instanceof Error) {
      const message = explainError(value.message);
      const stack = stackOf(value).replace(value.message, () => message);
      return JSON.stringify({ name: value.name, message, stack });
    }
    return JSON.stringify({ name: "Error", message: inspect(value), stack: "" });
  },
};
// BUNK-030/031/038: the evaluator's view of the running cell. Only the channel's handler gets these.
const BUN_CELL_MEMBERS = ["cellContext", "beginCell", "endCell", "isCellActive", "lateOutput", "logError", "checkpoint", "restore", "callReply"];
if (isBun) {
  Object.assign(cdpk, {
    cellContext,
    // Marks `token`'s cell as the running one; the returned promise rejects if an uncaught error fails it.
    beginCell(token) {
      activeToken = token;
      lastCell = token.cell;
      return new Promise((_, reject) => (failActiveCell = reject));
    },
    // With a token: only if it is still the active one. Without: the host abandoned the cell.
    endCell(token) {
      if (token !== undefined && token !== activeToken) return;
      // BUNK-024/028: an incomplete sequence at the end of the cell's own output belongs to the cell.
      for (const name of STREAM_NAMES) {
        const held = streamDecoders[name];
        if (held.owner === activeToken) sendOwnedText(name, held.decoder.decode(), activeToken);
      }
      activeToken = null;
      failActiveCell = null;
    },
    isCellActive: (token) => token === activeToken,
    lateOutput: (cell, name, text) => sendStreamText(name, text, cell),
    logError: (text) => writeErr(text),
  });
}
// BUNK-027: on Bun the channel's handler gets all of cdpk, while a cell sees
// none of the members that talk to the channel.
const cellVisibleCdpk = { ...cdpk };
const channelOnly = isBun ? ["hello", "barrier", ...BUN_CELL_MEMBERS] : ["hello"];
for (const name of channelOnly) delete cellVisibleCdpk[name];
// BUNK-035: a cell can neither replace nor delete the kernel namespace.
Object.defineProperty(globalThis, "__cdpk", { value: cellVisibleCdpk, enumerable: false, writable: false, configurable: false });

globalThis.jupyter = jupyter.namespace;
globalThis.prompt = jupyter.prompt;
globalThis.confirm = jupyter.confirm;
if (isDeno) {
  // Existing Deno notebooks use Deno.jupyter, but outside `deno jupyter`
  // that is a non-configurable getter that throws. The global binding
  // itself is configurable, so swap in an object with its own `jupyter`
  // that inherits everything else from the real namespace. Not a Proxy:
  // completion can't list a Proxy's properties, and Shift-Tab's
  // side-effect-free evaluation can't read through one (#132). So
  // Object.keys(Deno) and console.log(Deno) show only `jupyter`, and
  // Deno's functions are called with `this` set to this object (they
  // don't use it).
  const real = globalThis.Deno;
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, "Deno");
  const shim = Object.create(real, {
    jupyter: { value: jupyter.namespace, enumerable: true, configurable: true, writable: true },
  });
  Object.defineProperty(globalThis, "Deno", { ...descriptor, value: shim });
} else if (isBun && cdpkConfig?.compat === true) {
  await installBunCompat();
} else if (process.env.CDPK_DENO_COMPAT === "1" && globalThis.Deno === undefined) {
  // Opt-in (install --deno-compat): a Deno namespace for notebooks written
  // against `deno jupyter`. See runtime/deno-compat.mjs for the trade-off.
  // Absolute URL: the resolve hook re-parents this module's relative
  // imports to the notebook directory.
  const { createDenoShim, explainMissing } = await import(new URL("./deno-compat.mjs", import.meta.url).href);
  const shim = createDenoShim({ jupyter: jupyter.namespace });
  globalThis.Deno = shim;
  explainError = (text) => explainMissing(text, shim);
}

/**
 * DENOC-008..013, DENOC-020: the Deno-compatible Bun runtime. A `Deno` global with throwing stubs for what is not
 * implemented, `Deno.jupyter` whose broadcast returns a promise (D10), and the loader (D1) behind `__cdpk.import`.
 */
async function installBunCompat() {
  const here = (name) => new URL(name, import.meta.url).href;
  // N16: the host only passes a path that it found inside the package's own test/ directory.
  const hooks = cdpkConfig.testHooks ? await import(pathToFileURL(cdpkConfig.testHooks).href) : {};
  const { createDenoShim, SHIM_TARGET } = await import(here("./deno-compat.mjs"));
  const { createCompatLoader } = await import(here("./deno-loader-setup.mjs"));
  const log = (line) => writeErr(`[cdp-kernel] ${line}\n`);
  globalThis.Deno = createDenoShim({
    jupyter: denoJupyterNamespace(jupyter.namespace),
    target: SHIM_TARGET.bunCompat,
    mainModule: replUrl.href,
  });
  // DENOC-017: the corpus checker builds its loader with the same recipe.
  ({ loader: compatLoader } = createCompatLoader({ config: cdpkConfig, hooks, env: process.env, log }));
  compatLoader.install();
}
/**
 * An error's stack, with its first line naming the error. Bun now and then
 * (about one throw in twenty, #216) records a stack whose first line is a
 * bare "Error", though name and message are set; the frames are right, so
 * only the header is rebuilt.
 */
function stackOf(err) {
  const stack = err.stack;
  if (typeof stack !== "string") return "";
  const nl = stack.indexOf("\n");
  const first = nl === -1 ? stack : stack.slice(0, nl);
  if (first !== "Error" || !err.message) return stack;
  return `${err.name}: ${err.message}${nl === -1 ? "" : stack.slice(nl)}`;
}

// An error thrown later by a cell's timer or promise must not kill the kernel.
function uncaughtText(kind, err) {
  return `${kind}: ${explainError(err instanceof Error ? (stackOf(err) || err.message) : inspect(err))}\n`;
}
function reportUncaught(kind, err) {
  writeErr(uncaughtText(kind, err));
}

// BUNK-030/031: on Bun, an error while a cell runs fails that cell; any other is late output for its cell.
function failOrLate(kind, err, store, hasContext) {
  if (!runtimeReady) {
    reportUncaught(kind, err);
    process.exit(STARTUP_FAILURE_EXIT_CODE);
  }
  if (activeToken !== null && failActiveCell !== null && (!hasContext || store === activeToken || store === undefined)) {
    failActiveCell(err);
    return;
  }
  const cell = store?.cell ?? lastCell;
  if (cell === undefined) reportUncaught(kind, err);
  else sendStreamText("stderr", uncaughtText(kind, err), cell);
}
if (isDeno) {
  globalThis.addEventListener("unhandledrejection", (e) => {
    e.preventDefault();
    reportUncaught("Uncaught (in promise)", e.reason);
  });
  globalThis.addEventListener("error", (e) => {
    e.preventDefault();
    reportUncaught("Uncaught", e.error);
  });
} else if (isBun) {
  process.on("unhandledRejection", (err) => failOrLate("Uncaught (in promise)", err, undefined, false));
  process.on("uncaughtException", (err) => failOrLate("Uncaught", err, cellContext.getStore(), true));
} else {
  process.on("unhandledRejection", (err) => reportUncaught("Uncaught (in promise)", err));
  process.on("uncaughtException", (err) => reportUncaught("Uncaught", err));
}

// Keep the event loop alive between cells.
setInterval(() => {}, 1 << 30);

// A host killed by SIGKILL can't stop its runtime, and nothing visible to
// JS here changes when its inspector sessions drop, so watch for the host
// itself going: reparented, or no longer there (#219). Bun exits on its
// channel's EOF instead.
if (!isBun) {
  // Held here, so a cell that reassigns them can't break the watch.
  const proc = process;
  const exit = process.exit.bind(process);
  const host = proc.ppid;
  const hostGone = () => {
    if (proc.ppid !== host) return true;
    try {
      proc.kill(host, 0);
      return false;
    } catch (err) {
      return err?.code === "ESRCH";
    }
  };
  setInterval(() => {
    if (hostGone()) exit(1);
  }, 2000);
}

if (isBun) {
  const { startChannel } = await import("./bun-channel.mjs");
  const { createHandler } = await import("./evaluator.mjs");
  const { createCheckpointer } = await import("./checkpoint.mjs");
  const primordials = await import("./primordials.mjs");
  // Captured now, before any cell can patch them (BUNK-035).
  const { serialize, deserialize, describe } = await import("bun:jsc");
  const { types } = await import("node:util");
  const { existsSync, writeFileSync } = await import("node:fs");
  const bunHash = Bun.hash.bind(Bun);
  checkpointer = createCheckpointer({
    global: globalThis,
    serialize: (value) => serialize(value, { binaryType: "nodebuffer" }),
    deserialize,
    // Two seeds: a 64-bit collision must not restore the wrong data.
    hash: (bytes) => bunHash(bytes).toString(HASH_RADIX) + bunHash(bytes, SECOND_HASH_SEED).toString(HASH_RADIX),
    isProxy: types.isProxy,
    hasNamedOwnProperties: (value) => describeHasNamedProperties(describe(value)),
    primordials,
  });
  Object.assign(cdpk, {
    // BUNK-001/042: the host must learn the walk began before it starts, so this is the first statement.
    checkpoint(request) {
      channelWrite(JSON.stringify({ kind: "ckptStart", id: request.id, nonce: markerNonce }));
      const hook = request.testHook; // tests only: die, or hold the checkpoint open while a file exists
      if (hook?.exit === true) process.exit(CHECKPOINT_EXIT_CODE);
      if (typeof hook?.hold === "string") {
        if (typeof hook.spin === "string") writeFileSync(hook.spin, "1");
        while (existsSync(hook.hold)) { /* synchronous on purpose: the event loop must stay blocked */ }
      }
      return checkpointer.take(request);
    },
    // BUNK-019/020: per binding, so one bad copy does not lose the rest.
    restore(request) {
      if (request.testHook === TEST_HOOK_EXIT) process.exit(1);
      if (request.testHook === TEST_HOOK_HANG) return new Promise(() => {});
      const { restored, lost } = checkpointer.applyRestore(request, request.binary ?? EMPTY_BINARY, { atomic: false, declared: request.skip });
      return { restored, lost };
    },
    callReply(request) {
      const settle = pendingCalls.get(request.call);
      pendingCalls.delete(request.call);
      if (settle === undefined) writeErr(`[cdp-kernel] a callReply for no pending call (${request.call})\n`);
      else settle(request);
    },
  });
  channelWrite = startChannel(createHandler(cdpk), {
    versions: { runtime: bunVersion, bun: bunVersion, engine: `JavaScriptCore (WebKit ${process.versions.webkit.slice(0, 12)})` },
  }, undefined, () => markerNonce);
  runtimeReady = true;
}

function writeAllSync(stream, bytes) {
  while (bytes.length > 0) bytes = bytes.subarray(stream.writeSync(bytes));
}

async function platform() {
  if (isDeno) {
    return {
      inspect: (v) => Deno.inspect(v, { colors: true, depth: 4 }),
      inspectPlain: (v) => Deno.inspect(v, { colors: false, depth: 2 }),
      readFile: (p) => Deno.readFileSync(p),
      // writeSync can write part of the buffer; a record must go out whole.
      writeOut: (s) => writeAllSync(Deno.stdout, ENC.encode(s)),
      writeErr: (s) => writeAllSync(Deno.stderr, ENC.encode(s)),
      readStdin: (bytes) => Deno.stdin.readSync(bytes) ?? 0,
    };
  }
  const util = await import("node:util");
  const fs = await import("node:fs");
  // Bound now (BUNK-035): a cell can patch fs and util.
  const { readFileSync, readSync } = fs;
  const { inspect: utilInspect } = util;
  // Node writes to a pipe without blocking and queues what doesn't fit for
  // the event loop to flush. input() blocks the main thread in readSync, so
  // queued output, and the input_request's barrier marker after it, would
  // never reach the host (#131). Blocking writes finish before readSync
  // starts, as Node already does on Windows. Bun has no _handle and needs
  // its own fix (#180).
  const bunWriters = isBun ? await syncBunOutput() : null;
  if (!isBun) for (const stream of [process.stdout, process.stderr]) stream._handle?.setBlocking?.(true);
  return {
    inspect: (v) => utilInspect(v, { colors: true, depth: 4 }),
    inspectPlain: (v) => utilInspect(v, { colors: false, depth: 2 }),
    readFile: (p) => readFileSync(p),
    // Bound now: a cell or library that patches process.stdout.write to
    // capture output must not swallow message records (#271).
    // Bun: raw writes, because the patched process.stdout.write sends over
    // fd 3, and markers and runtime diagnostics belong on the pipes.
    writeOut: bunWriters ? bunWriters.writeOut : process.stdout.write.bind(process.stdout),
    writeErr: bunWriters ? bunWriters.writeErr : process.stderr.write.bind(process.stderr),
    readStdin: (bytes) => {
      for (;;) {
        try {
          return readSync(0, bytes, 0, bytes.length, null);
        } catch (err) {
          if (err.code !== "EAGAIN") throw err;
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
        }
      }
    },
  };
}

// Bun makes stdout and stderr non-blocking once process.stdout or
// process.stderr exists, and then queues what doesn't fit in the pipe for
// its event loop, console.log's output included. input() blocks the main
// thread in readSync, so queued output, and the input_request's barrier
// marker after it, would never reach the host (#180). Here every write
// finishes before it returns: process.stdout.write and process.stderr.write
// write through, and console is Node's Console over them, so console output
// is formatted as on Node.
async function syncBunOutput() {
  const { writeAll } = await import("./bun-channel.mjs");
  writeAllFd = writeAll;
  const { Console } = await import("node:console");
  for (const [stream, name] of [[process.stdout, "stdout"], [process.stderr, "stderr"]]) {
    stream.write = (chunk, encoding, callback) => {
      if (typeof encoding === "function") [callback, encoding] = [encoding, undefined];
      emitStream(name, chunk, encoding);
      if (callback) process.nextTick(callback);
      return true;
    };
  }
  const sync = new Console({ stdout: process.stdout, stderr: process.stderr, colorMode: true });
  for (const key of Object.keys(console)) {
    if (typeof sync[key] === "function") console[key] = sync[key].bind(sync);
  }
  return { writeOut: (text) => writeAll(STDOUT_FD, text), writeErr: (text) => writeAll(STDERR_FD, text) };
}

// The host writes two kinds of record to stdin, both read synchronously: a
// prompt's reply, as one JSON line, and a frontend comm message (#287), as
// a `comm <length>` line followed by that many bytes of JSON.
const COMM_HEADER = /^comm (\d+)$/;

/** `n` bytes from stdin, or null if it ends first. */
function readExactly(n) {
  const bytes = new Uint8Array(n);
  for (let at = 0; at < n;) {
    const got = readStdin(bytes.subarray(at));
    if (!got) return null;
    at += got;
  }
  return bytes;
}

function readLine() {
  const bytes = [];
  for (;;) {
    const byte = readExactly(1)?.[0] ?? null;
    if (byte === null) return bytes.length ? new TextDecoder().decode(new Uint8Array(bytes)) : null;
    if (byte === 0x0a) return new TextDecoder().decode(new Uint8Array(bytes));
    bytes.push(byte);
  }
}

/**
 * Comm records read while waiting for a prompt's reply. A comm message on
 * a kernel subshell (#417) can be written while a cell waits in input();
 * its dispatch runs after, and takes it from here.
 */
const commRecords = [];

/** Whether a read from stdin is in progress, and what waits for it to end. */
let stdinReading = false;
const afterStdinRead = [];

function readingStdin(read) {
  stdinReading = true;
  try {
    return read();
  } finally {
    endStdinRead();
  }
}

function endStdinRead() {
  stdinReading = false;
  // In order, so comm records are taken as the host wrote them.
  for (const resume of afterStdinRead.splice(0)) resume();
}

/** The next prompt reply's line; comm records before it are kept. */
function readInputReply() {
  return readingStdin(readInputReplyNow);
}

function readInputReplyNow() {
  for (;;) {
    const line = readLine();
    const comm = line === null ? null : COMM_HEADER.exec(line);
    if (comm === null) return line;
    const body = readExactly(Number(comm[1]));
    if (body !== null) commRecords.push(body);
  }
}

/** The next comm message, past any prompt reply left unread. */
function readCommRecord() {
  return readingStdin(readCommRecordNow);
}

function readCommRecordNow() {
  const kept = commRecords.shift();
  if (kept !== undefined) return JSON.parse(new TextDecoder().decode(kept));
  for (;;) {
    const line = readLine();
    if (line === null) throw new Error("stdin closed before a comm message arrived");
    const comm = COMM_HEADER.exec(line);
    if (comm === null) continue;
    const body = readExactly(Number(comm[1]));
    if (body === null) throw new Error("stdin closed in the middle of a comm message");
    return JSON.parse(new TextDecoder().decode(body));
  }
}
