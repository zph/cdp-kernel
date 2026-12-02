// A KernelTarget whose cells are scripted by the test, for KernelCore unit tests.
import type { EvaluateResult } from "../src/cdp.ts";
import type { KernelTarget } from "../src/target-api.ts";

export type Script = (script: string) => Promise<EvaluateResult>;

export function failure(message: string): EvaluateResult {
  return { result: { type: "undefined" }, exceptionDetails: { text: message, lineNumber: 0, columnNumber: 0 } } as EvaluateResult;
}

export const ok: EvaluateResult = { result: { type: "undefined" } } as EvaluateResult;

export function fakeTarget(evaluate: Script, transform: (code: string) => string = (code) => code): KernelTarget & { evaluated: string[] } {
  const evaluated: string[] = [];
  return {
    runtime: "bun",
    versions: { runtime: "0", engine: "fake" },
    evaluated,
    transform,
    evaluate: (script: string) => (evaluated.push(script), evaluate(script)),
    interrupt: async () => {},
    flush: async () => {},
    broadcastResult: async () => {},
    format: async () => ({}),
    dispatchComm: async () => ({ handled: false }),
    describeError: async () => ({ name: "Error", message: "failed", stack: "" }),
    propertyNames: async () => [],
    lexicalNames: async () => [],
    inspect: async () => null,
    replyInput: () => {},
    kill: () => {},
  };
}
