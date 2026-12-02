// @ts-self-types="./frames.d.mts"
// The fd 3 framing shared by the kernel host and the Bun runtime (BUNK-028).
// A frame is one UTF-8 JSON line, optionally followed by raw bytes. The bytes
// are read only when the reader's `expectsBinary` asks for them for that line,
// so a forged "binary" field on a frame nobody expects one for is ignored.
//
// Plain JavaScript: loads in Node and Bun.

import { Buffer, JSON, Math, Number } from "./primordials.mjs"; // BUNK-035

const NEWLINE = 0x0a;

/** BUNK-028: the longest line a reader keeps; a longer one is dropped, so a runaway writer can't grow the reader's memory. */
export const FRAME_MAX_LINE_BYTES = 64 * 2 ** 20;

export class FrameReader {
  #expectsBinary;
  #maxLineBytes;
  /** Bytes of the line being read; each is scanned for "\n" once. */
  #parts = [];
  #lineBytes = 0;
  /** Set once the line being read passed the maximum: the rest of it is discarded. */
  #discarding = false;
  /** The frame waiting for its binary bytes, and what is still missing. */
  #awaiting = null;

  constructor(expectsBinary = () => null, { maxLineBytes = FRAME_MAX_LINE_BYTES } = {}) {
    this.#expectsBinary = expectsBinary;
    this.#maxLineBytes = maxLineBytes;
  }

  /** `dropped` on a frame says how many bytes of an oversize line were discarded; its `msg` is undefined. */
  push(chunk) {
    const bytes = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    const frames = [];
    let at = 0;
    while (at < bytes.length) {
      if (this.#awaiting) {
        const take = Math.min(this.#awaiting.need, bytes.length - at);
        this.#awaiting.parts.push(bytes.subarray(at, at + take));
        this.#awaiting.need -= take;
        at += take;
        if (this.#awaiting.need === 0) {
          const { frame, parts } = this.#awaiting;
          frame.binary = Buffer.concat(parts);
          frames.push(frame);
          this.#awaiting = null;
        }
        continue;
      }
      const nl = bytes.indexOf(NEWLINE, at);
      const end = nl === -1 ? bytes.length : nl;
      this.#lineBytes += end - at;
      if (!this.#discarding && this.#lineBytes > this.#maxLineBytes) {
        this.#discarding = true;
        this.#parts = [];
      }
      if (!this.#discarding) this.#parts.push(bytes.subarray(at, end));
      at = end;
      if (nl === -1) break;
      at = nl + 1;
      if (this.#discarding) {
        frames.push({ msg: undefined, binary: null, dropped: this.#lineBytes });
        this.#discarding = false;
        this.#lineBytes = 0;
        continue;
      }
      const line = Buffer.concat(this.#parts).toString("utf8");
      this.#parts = [];
      this.#lineBytes = 0;
      const frame = { msg: parseLine(line), binary: null };
      const n = frame.msg === undefined ? null : this.#expectsBinary(frame.msg);
      if (Number.isSafeInteger(n) && n >= 0) {
        if (n === 0) {
          frame.binary = Buffer.alloc(0);
          frames.push(frame);
        } else {
          this.#awaiting = { frame, parts: [], need: n };
        }
      } else {
        frames.push(frame);
      }
    }
    return frames;
  }
}

function parseLine(line) {
  try {
    return JSON.parse(line);
  } catch {
    return undefined;
  }
}

/** JSON line for `obj`, then `binary` if given. Does not mutate `obj`. */
export function encodeFrame(obj, binary) {
  const head = Buffer.from(JSON.stringify(obj) + "\n");
  return binary === undefined ? head : Buffer.concat([head, binary]);
}
