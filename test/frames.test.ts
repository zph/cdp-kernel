// runtime/frames.mjs: the fd 3 framing shared by the kernel host and the Bun
// runtime. A JSON line may be followed by raw bytes, but only when the reader
// expects them for that line (design 2.3, H4).
import { test } from "node:test";
import assert from "node:assert/strict";
import { encodeFrame, FRAME_MAX_LINE_BYTES, FrameReader } from "../runtime/frames.mjs";

const CHUNK = 64 * 1024;
const NEWLINE = 0x0a;
const BIG_LINE_BYTES = 32 * 2 ** 20;

function chunks(bytes: Uint8Array, size: number): Uint8Array[] {
  const out: Uint8Array[] = [];
  for (let at = 0; at < bytes.length; at += size) out.push(bytes.subarray(at, at + size));
  return out;
}

test("FrameReader parses JSON lines split across chunks, including a split multibyte character", () => {
  const reader = new FrameReader();
  const bytes = Buffer.from('{"a":"é€"}\n{"b":2}\n');
  const frames = chunks(bytes, 3).flatMap((c) => reader.push(c));
  assert.deepEqual(frames.map((f) => f.msg), [{ a: "é€" }, { b: 2 }]);
  assert.ok(frames.every((f) => f.binary === null));
});

test("FrameReader honours binary only when the reader expects it for that line", () => {
  const payload = Buffer.from([0x0a, 0x00, 0xff, 0x0a, 0x7b]);
  const reader = new FrameReader((msg: { kind?: string; binary?: number }) => msg.kind === "reply" ? msg.binary ?? null : null);
  const bytes = Buffer.concat([encodeFrame({ kind: "reply", id: 1, binary: payload.length }, payload), encodeFrame({ kind: "x" })]);
  const frames = chunks(bytes, 2).flatMap((c) => reader.push(c));
  assert.equal(frames.length, 2);
  assert.deepEqual(frames[0].msg, { kind: "reply", id: 1, binary: payload.length });
  assert.deepEqual(frames[0].binary, payload);
  assert.deepEqual(frames[1].msg, { kind: "x" });
});

test("FrameReader ignores a forged binary field the reader does not expect, and keeps parsing", () => {
  const reader = new FrameReader(() => null);
  const frames = reader.push(Buffer.from('{"kind":"iopub","binary":1000000000}\n{"kind":"reply","id":2}\n'));
  assert.deepEqual(frames.map((f) => f.msg), [{ kind: "iopub", binary: 1000000000 }, { kind: "reply", id: 2 }]);
  assert.ok(frames.every((f) => f.binary === null));
});

test("FrameReader yields undefined for a line that isn't JSON, and goes on", () => {
  const reader = new FrameReader();
  const frames = reader.push(Buffer.from('not json\n{"ok":true}\n'));
  assert.deepEqual(frames.map((f) => f.msg), [undefined, { ok: true }]);
});

test("BUNK-028: FrameReader parses a 32 MiB line fed in 64 KiB chunks, searching each received byte once", () => {
  const text = "x".repeat(BIG_LINE_BYTES);
  const bytes = Buffer.from(JSON.stringify({ text }) + "\n");
  const reader = new FrameReader();
  // Measured from outside: how many received bytes newline searches cover.
  let searched = 0;
  const indexOf = Buffer.prototype.indexOf;
  Buffer.prototype.indexOf = function (this: Buffer, value: unknown, from?: number, ...rest: unknown[]) {
    if (value === NEWLINE) searched += this.length - (typeof from === "number" ? from : 0);
    return Reflect.apply(indexOf, this, [value, from, ...rest]);
  } as typeof indexOf;
  let frames;
  try {
    frames = chunks(bytes, CHUNK).flatMap((c) => reader.push(c));
  } finally {
    Buffer.prototype.indexOf = indexOf;
  }
  assert.equal(frames.length, 1);
  assert.equal((frames[0].msg as { text: string }).text.length, BIG_LINE_BYTES);
  assert.ok(searched > 0 && searched <= bytes.length, `searched ${searched} bytes of ${bytes.length}`);
});

test("FrameReader drops a line over its maximum length, says how much it dropped, and parses the next line", () => {
  assert.ok(FRAME_MAX_LINE_BYTES >= 16 * 2 ** 20, "the default must fit large stream frames");
  const reader = new FrameReader(() => null, { maxLineBytes: 1024 });
  const long = Buffer.from(JSON.stringify({ text: "y".repeat(2000) }) + "\n");
  const frames = chunks(Buffer.concat([long, Buffer.from('{"ok":1}\n')]), 100).flatMap((c) => reader.push(c));
  assert.equal(frames.length, 2);
  assert.equal(frames[0].msg, undefined);
  assert.equal(frames[0].dropped, long.length - 1);
  assert.deepEqual(frames[1].msg, { ok: 1 });
});
