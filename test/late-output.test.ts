// BUNK-026: output a cell writes after its reply is held, up to
// LATE_OUTPUT_MAX_BYTES, for the start of the next cell.
import { test } from "node:test";
import assert from "node:assert/strict";
import { LATE_OUTPUT_MAX_BYTES, LateOutput } from "../src/late-output.ts";

test("BUNK-026: LateOutput keeps blocks in order, merging consecutive writes of one cell and stream", () => {
  const late = new LateOutput();
  late.add(1, 1, "stdout", "a");
  late.add(1, 1, "stdout", "b");
  late.add(1, 1, "stderr", "c");
  late.add(2, 2, "stdout", "d");
  assert.deepEqual(late.take(), {
    blocks: [
      { executionCount: 1, name: "stdout", text: "ab" },
      { executionCount: 1, name: "stderr", text: "c" },
      { executionCount: 2, name: "stdout", text: "d" },
    ],
    dropped: 0,
  });
  assert.deepEqual(late.take(), { blocks: [], dropped: 0 });
});

test("BUNK-026: LateOutput holds at most its limit in UTF-8 bytes and counts what it dropped", () => {
  const late = new LateOutput(10);
  late.add(1, 1, "stdout", "é".repeat(4)); // 8 bytes
  late.add(1, 1, "stdout", "xyz"); // 2 fit, 1 dropped
  late.add(1, 1, "stdout", "more"); // all dropped
  const { blocks, dropped } = late.take();
  assert.equal(Buffer.byteLength(blocks.map((b) => b.text).join("")), 10);
  assert.equal(dropped, 5);
});

test("BUNK-026: the default limit is 1 MiB", () => {
  assert.equal(LATE_OUTPUT_MAX_BYTES, 2 ** 20);
});
