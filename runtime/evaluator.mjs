// The in-process evaluator behind the targets that don't use CDP: Bun (#7),
// over a pipe (bun-channel.mjs), and workerd (#8), inside a request
// (workerd-worker.mjs). Cells arrive as global code from
// src/transform.ts's transformCellForEval, whose value is a promise of the
// boxed result. Requests and replies mirror the CDP calls the kernel makes
// of the other targets.
//
// No imports: this file must load in every target.

// Captured at load, before any cell can overwrite a global (BUNK-035).
const { Object, Set, Map, Error, JSON, SyntaxError, Promise, Array, RegExp } = globalThis;
const indirectEval = globalThis.eval;
const logToConsole = globalThis.console.error.bind(globalThis.console);

/** BUNK-012: the marker src/transform.ts puts before the JSON list of names a cell declares (test/transform.test.ts keeps them equal). */
export const EVAL_NAMES_TAG = "cdpk:names=";
const NAMES_TAG_PATTERN = new RegExp(`/\\*${EVAL_NAMES_TAG}(\\[[^\\n]*\\])\\*/$`);
const LINE_BREAK = "\n";

/** The names in the tag ending line 1 of `code`, or [] (logged) when it is missing or malformed. */
function declaredNames(code, log) {
  const firstLine = typeof code === "string" ? code.slice(0, code.indexOf(LINE_BREAK) === -1 ? code.length : code.indexOf(LINE_BREAK)) : "";
  const match = NAMES_TAG_PATTERN.exec(firstLine);
  try {
    if (match === null) throw new Error("no names tag at the end of line 1");
    const names = JSON.parse(match[1]);
    if (!Array.isArray(names) || names.some((n) => typeof n !== "string")) throw new Error("the names tag is not a list of strings");
    return names;
  } catch (err) {
    log(`[cdp-kernel] cell names unavailable, so a rollback cannot protect them: ${err.message}\n`);
    return [];
  }
}

/** Own and inherited property names, as Runtime.getProperties lists them. */
export function propertyNames(value) {
  if (value === null || value === undefined) return [];
  const names = new Set();
  for (let o = Object(value); o !== null; o = Object.getPrototypeOf(o)) {
    for (const name of Object.getOwnPropertyNames(o)) names.add(name);
  }
  return [...names];
}

/**
 * Answers the host's requests. `shim` is globalThis.__cdpk; `evaluate` runs
 * global code. Values the host refers to later (a result to display, an
 * error to describe) stay here under a handle, the stand-in for a CDP
 * objectId.
 */
export function createHandler(shim, evaluate = (code) => (0, indirectEval)(code)) {
  const handles = new Map();
  let nextHandle = 0;
  const remote = (value) => {
    const objectId = `h${++nextHandle}`;
    handles.set(objectId, value);
    return { type: value === null ? "object" : typeof value, objectId };
  };
  const take = (objectId) => {
    const value = handles.get(objectId);
    handles.delete(objectId);
    return value;
  };

  // BUNK-038: the token of the cell now running, which an abort may name.
  let runningToken = null;

  return async function handle(request) {
    switch (request.op) {
      case "ping":
        return {};
      case "hello":
        shim.hello?.(request.nonce);
        return {};
      case "eval": {
        // The host uses a result's handle before its next cell.
        handles.clear();
        shim.startCell?.();
        // BUNK-030/031/038: the token names the cell for async context and late output.
        const token = {
          cell: request.cell,
          executionCount: request.executionCount,
          names: declaredNames(request.code, shim.logError ?? logToConsole),
        };
        const cellFailure = shim.beginCell?.(token);
        runningToken = token;
        try {
          let running;
          try {
            const run = () => evaluate(request.code);
            running = Promise.resolve(shim.cellContext ? shim.cellContext.run(token, run) : run());
          } catch (err) {
            // BUNK-032: only a parse error, thrown before any of the cell ran, may be retried as written.
            return {
              exceptionDetails: {
                text: "Uncaught",
                lineNumber: 0,
                columnNumber: 0,
                exception: remote(err),
                ...(err instanceof SyntaxError ? { syntax: true } : {}),
              },
            };
          }
          // BUNK-038: a cell the host abandoned rejects later, and no request is left to carry it.
          running.then(undefined, (err) => {
            if (shim.isCellActive?.(token) !== false) return;
            const { stack, message } = JSON.parse(shim.describeError(err));
            shim.lateOutput?.(token.cell, "stderr", `Uncaught (in interrupted cell): ${stack || message}\n`);
          });
          const box = await (cellFailure ? Promise.race([running, cellFailure]) : running);
          return { result: box === undefined ? { type: "undefined" } : remote(box[0]) };
        } catch (err) {
          return {
            exceptionDetails: { text: "Uncaught", lineNumber: 0, columnNumber: 0, exception: remote(err) },
          };
        } finally {
          if (runningToken === token) runningToken = null;
          shim.endCell?.(token);
        }
      }
      case "broadcast":
        // BUNK-033: a result that can't be formatted comes back as the cell's error.
        return { error: (await shim.broadcastResult(request.count, take(request.handle), { reportError: request.reportError !== false }))?.error };
      case "format":
        return { value: await shim.formatJson(request.handle === undefined ? undefined : take(request.handle)) };
      case "describe":
        return { value: shim.describeError(take(request.handle)) };
      case "comm":
        try {
          const handled = await shim.commDispatch(
            request.msgType,
            request.content,
            request.metadata,
            request.buffers,
            request.ownSignal === true,
          );
          return { handled: handled === true };
        } catch (err) {
          return { error: JSON.parse(shim.describeError(err)) };
        }
      case "props": {
        // Completion's expression is a dotted path; resolved by descriptor
        // where the shim can, so completing `obj.` never runs a getter (#10).
        if (typeof shim.resolvePath === "function") {
          const resolved = shim.resolvePath(request.expr);
          return { names: resolved.found && !resolved.accessor ? propertyNames(resolved.value) : [] };
        }
        let value;
        try {
          value = evaluate(`(${request.expr})`);
        } catch {
          return { names: [] };
        }
        return { names: propertyNames(value) };
      }
      case "inspect":
        return { text: shim.inspectPath(request.path, request.detail ?? 0) };
      // BUNK-001/002/019: the checkpointer's work, in the shim (Bun only).
      case "checkpoint":
        return shim.checkpoint(request);
      case "restore":
        return shim.restore(request);
      // The host's answer to a `call` frame: nothing goes back (no id).
      case "callReply":
        shim.callReply(request);
        return undefined;
      case "barrier":
        return { value: shim.barrier() };
      case "abort": {
        // After an interrupt: jupyter.signal (#418). BUNK-038: a number names the cell the interrupt was for, so a
        // later cell is left alone. A boolean (workerd, or a cell evaluated without a seq) or no field is the older
        // form: true or absent means whichever cell runs, false means none.
        const cell = request.cell;
        const legacy = cell === undefined || typeof cell === "boolean";
        const aborts = legacy ? cell !== false : runningToken !== null && cell === runningToken.cell;
        shim.abortSignal?.(aborts);
        if (aborts && runningToken !== null) shim.endCell?.(runningToken);
        return {};
      }
      default:
        throw new Error(`unknown request ${JSON.stringify(request.op)}`);
    }
  };
}
