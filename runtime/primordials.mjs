// BUNK-035: on Bun a cell's `const JSON = 1` becomes a write to globalThis.JSON,
// so runtime code that runs after cells must not look globals up at call time.
// This module captures the intrinsics at load (before any cell) and exports them
// under their global names; import from here instead of using the bare global.
const g = globalThis;

const ObjectRef = g.Object;
const ReflectRef = g.Reflect;
const MapRef = g.Map;
const SetRef = g.Set;
const WeakMapRef = g.WeakMap;
const ArrayRef = g.Array;
const StringRef = g.String;
const NumberRef = g.Number;
const ErrorRef = g.Error;
const SyntaxErrorRef = g.SyntaxError;
const SymbolRef = g.Symbol;
const JSONRef = g.JSON;
const PromiseRef = g.Promise;
const TextDecoderRef = g.TextDecoder;
const TextEncoderRef = g.TextEncoder;
const Uint8ArrayRef = g.Uint8Array;
const Int32ArrayRef = g.Int32Array;
const SharedArrayBufferRef = g.SharedArrayBuffer;
const AtomicsRef = g.Atomics;
const BufferRef = g.Buffer;
const processRef = g.process;
const evalRef = g.eval;
const MathRef = g.Math;
const DateRef = g.Date;
const FunctionRef = g.Function;
const RegExpRef = g.RegExp;
const BooleanRef = g.Boolean;
const BigIntRef = g.BigInt;
const ArrayBufferRef = g.ArrayBuffer;
const DataViewRef = g.DataView;
const URLRef = g.URL;
const btoaRef = g.btoa;
const atobRef = g.atob;
const setImmediateRef = g.setImmediate;
const setTimeoutRef = g.setTimeout;
const clearTimeoutRef = g.clearTimeout;
const setIntervalRef = g.setInterval;
const clearIntervalRef = g.clearInterval;
const cryptoRef = g.crypto;
const AbortControllerRef = g.AbortController;
const queueMicrotaskRef = g.queueMicrotask;
const structuredCloneRef = g.structuredClone;
const performanceRef = g.performance;

export {
  ObjectRef as Object,
  ReflectRef as Reflect,
  MapRef as Map,
  SetRef as Set,
  WeakMapRef as WeakMap,
  ArrayRef as Array,
  StringRef as String,
  NumberRef as Number,
  ErrorRef as Error,
  SyntaxErrorRef as SyntaxError,
  SymbolRef as Symbol,
  JSONRef as JSON,
  PromiseRef as Promise,
  TextDecoderRef as TextDecoder,
  TextEncoderRef as TextEncoder,
  Uint8ArrayRef as Uint8Array,
  Int32ArrayRef as Int32Array,
  SharedArrayBufferRef as SharedArrayBuffer,
  AtomicsRef as Atomics,
  BufferRef as Buffer,
  processRef as process,
  evalRef as eval,
  MathRef as Math,
  DateRef as Date,
  FunctionRef as Function,
  RegExpRef as RegExp,
  BooleanRef as Boolean,
  BigIntRef as BigInt,
  ArrayBufferRef as ArrayBuffer,
  DataViewRef as DataView,
  URLRef as URL,
  btoaRef as btoa,
  atobRef as atob,
  setImmediateRef as setImmediate,
  setTimeoutRef as setTimeout,
  clearTimeoutRef as clearTimeout,
  setIntervalRef as setInterval,
  clearIntervalRef as clearInterval,
  cryptoRef as crypto,
  AbortControllerRef as AbortController,
  queueMicrotaskRef as queueMicrotask,
  structuredCloneRef as structuredClone,
  performanceRef as performance,
};

export const jsonStringify = JSONRef.stringify.bind(JSONRef);
export const jsonParse = JSONRef.parse.bind(JSONRef);
