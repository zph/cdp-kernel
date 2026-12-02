// Output a cell wrote after its execute_reply, held for the start of the
// next cell (BUNK-026).

export const LATE_OUTPUT_MAX_BYTES = 2 ** 20;

/** The label of late output from a cell whose parent header is no longer kept. */
export const UNKNOWN_EARLIER_CELL = "earlier" as const;

/** The label of output that carries no cell: idle, or during a silent, complete, inspect or comm request. */
export const UNKNOWN_CELL = "unknown" as const;

export type LateStream = "stdout" | "stderr";

export interface LateBlock {
  executionCount: number | null | typeof UNKNOWN_EARLIER_CELL | typeof UNKNOWN_CELL;
  name: LateStream;
  text: string;
}

const encoder = new TextEncoder();

/** The longest prefix of `text` that fits in `bytes` UTF-8 bytes, cut on a character boundary. */
function prefixWithin(text: string, bytes: number): string {
  let used = 0;
  let end = 0;
  for (const char of text) {
    const size = encoder.encode(char).length;
    if (used + size > bytes) break;
    used += size;
    end += char.length;
  }
  return text.slice(0, end);
}

export class LateOutput {
  readonly #maxBytes: number;
  readonly #blocks: (LateBlock & { seq: number })[] = [];
  #bytes = 0;
  #dropped = 0;

  constructor(maxBytes: number = LATE_OUTPUT_MAX_BYTES) {
    this.#maxBytes = maxBytes;
  }

  add(seq: number, executionCount: number | null | typeof UNKNOWN_EARLIER_CELL | typeof UNKNOWN_CELL, name: LateStream, text: string): void {
    const total = encoder.encode(text).length;
    const kept = total <= this.#maxBytes - this.#bytes ? text : prefixWithin(text, this.#maxBytes - this.#bytes);
    const keptBytes = kept === text ? total : encoder.encode(kept).length;
    this.#dropped += total - keptBytes;
    if (kept === "") return;
    this.#bytes += keptBytes;
    const last = this.#blocks[this.#blocks.length - 1];
    if (last !== undefined && last.seq === seq && last.name === name) last.text += kept;
    else this.#blocks.push({ seq, executionCount, name, text: kept });
  }

  take(): { blocks: LateBlock[]; dropped: number } {
    const blocks = this.#blocks.splice(0).map(({ executionCount, name, text }) => ({ executionCount, name, text }));
    const dropped = this.#dropped;
    this.#bytes = 0;
    this.#dropped = 0;
    return { blocks, dropped };
  }
}
