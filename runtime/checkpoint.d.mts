import type * as Primordials from "./primordials.mjs";

/** Why a binding is held as a live reference instead of a copy (BUNK-003). */
export const RefReason: {
  readonly Accessor: "accessor";
  readonly NonExtensible: "non-extensible";
  readonly SymbolKey: "symbol-key";
  readonly NonConfigurable: "non-configurable";
  readonly Proxy: "proxy";
  readonly Function: "function";
  readonly Error: "error";
  readonly Buffer: "buffer";
  readonly Class: "class";
  readonly Symbol: "symbol";
  readonly TooLarge: "too-large";
  readonly OverTotal: "over-total";
  readonly NotCloneable: "not-cloneable";
  readonly NonEnumerable: "non-enumerable";
  readonly NamedProperty: "named-property";
};

export interface CheckpointLimits {
  /** Largest copy of one binding, in bytes (BUNK-003). */
  binding: number;
  /** What is left of the checkpoint's whole budget (BUNK-005). */
  single: number;
}

export interface TakeRequest {
  ckpt: number;
  base?: number | null;
  keep?: number[];
  limits?: Partial<CheckpointLimits>;
}

export interface CopyBinding {
  name: string;
  kind: "copy";
  hash: string;
  bytes: number;
  /** Offset and length in the reply's binary, or null when the host already holds this hash. */
  blob: [number, number] | null;
}

export interface RefBinding {
  name: string;
  kind: "ref";
  reason: string;
  changed: boolean;
  message?: string;
}

export type CheckpointBinding = CopyBinding | RefBinding;

export interface RestorePayload {
  ckpt: number;
  copies: { name: string; blob: [number, number] }[];
  refs: string[];
  /** Reference-only names whose live reference died with an earlier runtime: reported lost, left unchanged. */
  gone?: string[];
}

export interface RestoreOptions {
  /** Names left unchanged; wins over `declared`. */
  keep?: string[];
  /** The calling cell's own names: restored, or assigned `undefined` (`cleared`) when the checkpoint has none. */
  declared?: string[];
  atomic: boolean;
}

export interface RestoreResult {
  /** Every name written back, copies and references. */
  restored: string[];
  removed: string[];
  /** Declared names the checkpoint lacks, assigned `undefined` instead of deleted. */
  cleared: string[];
  /** Atomic mode only: names left unchanged because their property cannot take the write. */
  blocked: { name: string; reason: string }[];
  /** The restored names that are live references (a subset of `restored`). */
  referenceOnly: string[];
  /** The names `keep` left alone. */
  kept: string[];
  lost: { name: string; reason: string }[];
}

export interface CheckpointerDeps {
  global: object;
  serialize: (value: unknown) => Uint8Array;
  deserialize: (bytes: Uint8Array) => unknown;
  hash: (bytes: Uint8Array) => { toString(radix?: number): string };
  isProxy: (value: unknown) => boolean;
  /** True when a typed array has an own string-keyed property; must not list its indices. */
  hasNamedOwnProperties: (value: object) => boolean;
  primordials: typeof Primordials;
}

export interface Checkpointer {
  userBindingNames(): string[];
  take(request: TakeRequest): { bindings: CheckpointBinding[]; binary: Uint8Array };
  applyRestore(payload: RestorePayload, binary: Uint8Array, options: RestoreOptions): RestoreResult;
}

export function createCheckpointer(deps: CheckpointerDeps): Checkpointer;
