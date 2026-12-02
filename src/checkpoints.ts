// The host's store of the Bun runtime's checkpoints (BUNK-005, 009, 016, 041, 043).
// A checkpoint is a record of every user binding at one moment: deep copies as
// blobs shared by hash, and reference-only bindings that stay in the runtime.
// Plain TypeScript, no Node imports beyond the Buffer type.

import type { Buffer } from "node:buffer";

/** BUNK-005: the newest checkpoints kept, besides the protected ones. */
export const CHECKPOINT_KEEP = 3;
export const CHECKPOINT_BINDING_MAX_BYTES = 64 * 2 ** 20;
export const CHECKPOINT_TOTAL_MAX_BYTES = 512 * 2 ** 20;
/** BUNK-005: one checkpoint's deep copies; /4 so the four protected checkpoints fit inside the total. */
export const CHECKPOINT_SINGLE_MAX_BYTES = CHECKPOINT_TOTAL_MAX_BYTES / 4;
export const CheckpointPhase = { Pre: "pre", Post: "post" } as const;
export const BindingKind = { Copy: "copy", Ref: "ref" } as const;
export const CellStatus = { Ok: "ok", Error: "error", Died: "died" } as const;

/** How many cells' statuses are remembered beyond those the kept checkpoints and the latest failure need. */
const STATUS_SLACK = 64;

/** The "Failed cell" term: an error, or the runtime's death during the cell. Interrupted-before-the-cell records no status. */
export const isFailedStatus = (status: CellStatusName | undefined): boolean =>
  status === CellStatus.Error || status === CellStatus.Died;

export type CheckpointPhaseName = typeof CheckpointPhase[keyof typeof CheckpointPhase];
export type BindingKindName = typeof BindingKind[keyof typeof BindingKind];
export type CellStatusName = typeof CellStatus[keyof typeof CellStatus];

export interface Binding {
  kind: BindingKindName;
  /** Copies: "<hex>:<length>", the key of the blob. */
  hash?: string;
  bytes: number;
  /** References: why no copy was made. */
  reason?: string;
  /** References: the runtime found the value changed since its base checkpoint. */
  changed?: boolean;
  /** The executionCount of the cell that last assigned it; null for a silent request or a timer (BUNK-021). */
  lastAssignedBy: number | null;
}

export interface Checkpoint {
  id: number;
  /** The execution count of the cell this checkpoint belongs to. */
  count: number;
  phase: CheckpointPhaseName;
  /** The runtime process that took it (CheckpointStore.newRuntime). */
  runtime: number;
  bindings: Map<string, Binding>;
  /** BUNK-041: why restoring from it is not attempted. */
  unrestorable?: string;
}

/** BUNK-016: what `await jupyter.checkpoints()` returns for each kept checkpoint. */
export interface CheckpointInfo {
  count: number;
  phase: CheckpointPhaseName;
  failed: boolean;
  names: string[];
  referenceOnly: string[];
  bytes: number;
}

export interface CheckpointLimits {
  keep: number;
  total: number;
}

export const DEFAULT_CHECKPOINT_LIMITS: CheckpointLimits = { keep: CHECKPOINT_KEEP, total: CHECKPOINT_TOTAL_MAX_BYTES };

export class CheckpointStore {
  readonly #limits: CheckpointLimits;
  /** Oldest first. */
  #checkpoints: Checkpoint[] = [];
  readonly #blobs = new Map<string, { data: Buffer; refs: number }>();
  readonly #statuses = new Map<number, CellStatusName>();
  #lastId = 0;
  #lastRuntime = 0;

  constructor(limits: CheckpointLimits = DEFAULT_CHECKPOINT_LIMITS) {
    this.#limits = limits;
  }

  nextId(): number {
    return ++this.#lastId;
  }

  newRuntime(): number {
    return ++this.#lastRuntime;
  }

  /**
   * Stores `cp`. Each copy binding's blob comes from `blobs` (by hash) or,
   * when the runtime deduplicated it, from a blob the store already holds.
   * `ranBetween` is credited as `lastAssignedBy` to every binding new or
   * changed since the previous checkpoint; the others inherit theirs.
   */
  add(cp: Checkpoint, blobs: Map<string, Buffer>, ranBetween: number | null): void {
    const previous = this.newest();
    const resolved = new Map<string, Buffer>();
    for (const [name, binding] of cp.bindings) {
      if (binding.kind !== BindingKind.Copy) continue;
      const hash = binding.hash;
      const data = hash === undefined ? undefined : blobs.get(hash) ?? this.#blobs.get(hash)?.data;
      if (hash === undefined || data === undefined) throw new Error(`checkpoint ${cp.id}: no blob for binding ${name}`);
      resolved.set(hash, data);
    }
    for (const [name, binding] of cp.bindings) {
      const before = previous?.bindings.get(name);
      binding.lastAssignedBy = before !== undefined && !differs(before, binding) ? before.lastAssignedBy : ranBetween;
      if (binding.kind === BindingKind.Copy) this.#retain(binding.hash!, resolved.get(binding.hash!)!);
    }
    this.#checkpoints.push(cp);
    this.#evict();
  }

  /**
   * BUNK-012: stores `cp` as the pre-cell checkpoint of `count`. The new one is added first, so its blobs
   * are held before the old one's are released; only then is the old one dropped.
   */
  replacePre(count: number, cp: Checkpoint, blobs: Map<string, Buffer>, ranBetween: number | null): void {
    const old = this.pre(count);
    this.add(cp, blobs, ranBetween);
    if (old === undefined || old === cp || !this.#checkpoints.includes(old)) return;
    this.#checkpoints = this.#checkpoints.filter((c) => c !== old);
    this.#release(old);
  }

  setStatus(count: number, status: CellStatusName): void {
    this.#statuses.set(count, status);
  }

  statusOf(count: number): CellStatusName | undefined {
    return this.#statuses.get(count);
  }

  /** BUNK-012, BUNK-015: the pre-cell checkpoint of the most recent failed cell, if it is kept. */
  latestFailedPre(): Checkpoint | undefined {
    const count = this.latestFailedCount();
    return count === undefined ? undefined : this.pre(count);
  }

  /** BUNK-012: the execution count of the most recent failed cell, kept checkpoint or not. */
  latestFailedCount(): number | undefined {
    let latest: number | undefined;
    for (const [count, status] of this.#statuses) {
      if (isFailedStatus(status) && (latest === undefined || count > latest)) latest = count;
    }
    return latest;
  }

  /** BUNK-015: the failed cells whose pre-cell checkpoint is kept, ascending. */
  failedCountsWithPre(): number[] {
    return this.keptPreCounts().filter((count) => isFailedStatus(this.#statuses.get(count)));
  }

  pre(count: number): Checkpoint | undefined {
    return this.#find(count, CheckpointPhase.Pre);
  }

  post(count: number): Checkpoint | undefined {
    return this.#find(count, CheckpointPhase.Post);
  }

  newest(): Checkpoint | undefined {
    return this.#checkpoints.at(-1);
  }

  newestFrom(runtime: number): Checkpoint | undefined {
    return this.#checkpoints.findLast((cp) => cp.runtime === runtime);
  }

  /** BUNK-041. */
  markUnrestorable(id: number, why: string): void {
    const cp = this.#checkpoints.find((c) => c.id === id);
    if (cp !== undefined) cp.unrestorable = why;
  }

  /** BUNK-041: a runtime that died after restoring, before completing a cell, taints everything it took. */
  markRuntimeUnrestorable(runtime: number, why: string): void {
    for (const cp of this.#checkpoints) if (cp.runtime === runtime) cp.unrestorable = why;
  }

  keptIds(): number[] {
    return this.#checkpoints.map((cp) => cp.id);
  }

  /** The counts whose pre-cell checkpoint is kept, ascending. */
  keptPreCounts(): number[] {
    return this.#checkpoints.filter((cp) => cp.phase === CheckpointPhase.Pre).map((cp) => cp.count);
  }

  /** BUNK-016: oldest first. */
  list(): CheckpointInfo[] {
    return this.#checkpoints.map((cp) => {
      const names: string[] = [];
      const referenceOnly: string[] = [];
      let bytes = 0;
      for (const [name, binding] of cp.bindings) {
        names.push(name);
        if (binding.kind === BindingKind.Ref) referenceOnly.push(name);
        else bytes += binding.bytes;
      }
      return { count: cp.count, phase: cp.phase, failed: isFailedStatus(this.#statuses.get(cp.count)), names, referenceOnly, bytes };
    });
  }

  blob(hash: string): Buffer | undefined {
    return this.#blobs.get(hash)?.data;
  }

  /** The sum of the distinct blobs held. */
  totalBytes(): number {
    let total = 0;
    for (const { data } of this.#blobs.values()) total += data.length;
    return total;
  }

  /** BUNK-009. Ids and runtime numbers keep increasing. */
  clear(): void {
    this.#checkpoints = [];
    this.#blobs.clear();
    this.#statuses.clear();
  }

  #find(count: number, phase: CheckpointPhaseName): Checkpoint | undefined {
    return this.#checkpoints.findLast((cp) => cp.count === count && cp.phase === phase);
  }

  #retain(hash: string, data: Buffer): void {
    const held = this.#blobs.get(hash);
    if (held === undefined) this.#blobs.set(hash, { data, refs: 1 });
    else held.refs++;
  }

  #release(cp: Checkpoint): void {
    for (const binding of cp.bindings.values()) {
      if (binding.kind !== BindingKind.Copy || binding.hash === undefined) continue;
      const held = this.#blobs.get(binding.hash);
      if (held === undefined) continue;
      if (--held.refs <= 0) this.#blobs.delete(binding.hash);
    }
  }

  /** BUNK-005: the checkpoints eviction never drops. */
  #protected(): Set<Checkpoint> {
    const keep = new Set<Checkpoint>();
    const newest = this.newest();
    if (newest === undefined) return keep;
    keep.add(newest);
    const newestPre = this.#checkpoints.findLast((cp) => cp.phase === CheckpointPhase.Pre);
    if (newestPre !== undefined) keep.add(newestPre);
    const failed = this.latestFailedPre();
    if (failed !== undefined) keep.add(failed);
    return keep;
  }

  #evict(): void {
    const protectedSet = this.#protected();
    const unprotectedCount = () => this.#checkpoints.length - protectedSet.size;
    while (unprotectedCount() > this.#limits.keep || this.totalBytes() > this.#limits.total) {
      const victim = this.#checkpoints.find((cp) => !protectedSet.has(cp));
      if (victim === undefined) break;
      this.#checkpoints = this.#checkpoints.filter((cp) => cp !== victim);
      this.#release(victim);
    }
    this.#pruneStatuses();
  }

  /** Statuses matter for kept checkpoints and the latest failure; the rest are dropped, with some slack. */
  #pruneStatuses(): void {
    if (this.#statuses.size <= this.#checkpoints.length + STATUS_SLACK) return;
    const latestFailed = this.latestFailedCount();
    const kept = new Set(this.#checkpoints.map((cp) => cp.count));
    const newestCount = this.newest()?.count ?? 0;
    for (const count of [...this.#statuses.keys()]) {
      if (count !== latestFailed && !kept.has(count) && count < newestCount) this.#statuses.delete(count);
    }
  }
}

/** Whether a binding in a later checkpoint is not the same value as in the earlier one. */
function differs(before: Binding, after: Binding): boolean {
  if (before.kind !== after.kind) return true;
  if (after.kind === BindingKind.Copy) return before.hash !== after.hash;
  return after.changed === true;
}
