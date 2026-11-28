// BUNK-026 attribution in KernelCore: late output of a cell too old to still
// have its parent header kept is labelled as such, not as a silent request.
import { test } from "node:test";
import assert from "node:assert/strict";
import { KernelCore, LATE_PARENTS_KEEP } from "../src/kernel-core.ts";
import type { TargetEvents } from "../src/target-api.ts";
import { FakeChannels } from "./fake-channels.ts";
import { fakeTarget, ok } from "./fake-target.ts";

test("BUNK-026: late output from a cell past the kept parents is labelled as an earlier cell", async () => {
  const channels = new FakeChannels();
  let events: TargetEvents | undefined;
  const target = Object.assign(fakeTarget(async () => ok), { holdsLateOutput: true });
  const core = new KernelCore({
    runtime: "test", version: "0", channels, log: () => {}, exit: () => {},
    launchTarget: async (e) => ((events = e), target),
  });
  void core.run();
  try {
    for (let i = 0; i <= LATE_PARENTS_KEEP; i++) {
      await channels.replyOf("execute_reply", channels.push("shell", "execute_request", { code: `c${i}` }));
    }
    events!.late!(1, "stdout", "from the first cell\n");
    const next = channels.push("shell", "execute_request", { code: "next" });
    await channels.replyOf("execute_reply", next);
    const replay = channels.published
      .filter((m) => m.parentHeader.msg_id === next && m.header.msg_type === "stream")
      .map((m) => String(m.content.text)).join("");
    assert.match(replay, /from the first cell/);
    assert.match(replay, /an earlier cell/);
    assert.doesNotMatch(replay, /silent request/);
    const immediate = channels.published.find((m) => m.header.msg_type === "stream" && String(m.content.text) === "from the first cell\n");
    assert.ok(immediate, "the late output is published when it arrives");
    assert.equal(immediate.parentHeader.msg_id, undefined, "an evicted cell's output is not credited to the current cell");
  } finally {
    core.stopping();
  }
});

function harness(evaluate: (events: TargetEvents, ids: { current: () => string }) => Promise<void>) {
  const channels = new FakeChannels();
  let events: TargetEvents | undefined;
  let current = "";
  const base = fakeTarget(async () => (await evaluate(events!, { current: () => current }), ok));
  const target = Object.assign(base, { holdsLateOutput: true });
  const core = new KernelCore({
    runtime: "test", version: "0", channels, log: () => {}, exit: () => {},
    launchTarget: async (e) => ((events = e), target),
  });
  void core.run();
  return { channels, core, target, events: () => events!, setCurrent: (id: string) => (current = id) };
}

const textsOf = (channels: FakeChannels, parentId: string, needle: string) =>
  channels.published.filter((m) => m.header.msg_type === "stream" && m.parentHeader.msg_id === parentId && String(m.content.text).includes(needle));

test("BUNK-026: late output from a remembered cell is published under that cell's parent header", async () => {
  const h = harness(async () => {});
  try {
    const first = h.channels.push("shell", "execute_request", { code: "a" });
    await h.channels.replyOf("execute_reply", first);
    h.events().late!(1, "stdout", "after-reply\n");
    const immediate = h.channels.published.find((m) => String(m.content.text) === "after-reply\n");
    assert.equal(immediate?.parentHeader.msg_id, first);
  } finally {
    h.core.stopping();
  }
});

test("BUNK-024 BUNK-025 BUNK-026: output a cell writes before its execute_reply is published once and not replayed", async () => {
  const h = harness(async (events) => events.late!(1, "stdout", "tick-early\n"));
  try {
    const first = h.channels.push("shell", "execute_request", { code: "a" });
    await h.channels.replyOf("execute_reply", first);
    assert.equal(textsOf(h.channels, first, "tick-early").length, 1);
    const next = h.channels.push("shell", "execute_request", { code: "b" });
    await h.channels.replyOf("execute_reply", next);
    assert.equal(textsOf(h.channels, next, "tick-early").length, 0, "no replay in the next cell");
  } finally {
    h.core.stopping();
  }
});

test("BUNK-024: a failing eval flushes the target before execute_reply", async () => {
  let flushed = 0;
  const h = harness(async () => {
    throw new Error("eval blew up");
  });
  h.target.flush = async () => {
    flushed++;
    h.events().stream("stdout", "pending-on-barrier\n");
  };
  try {
    const id = h.channels.push("shell", "execute_request", { code: "a" });
    const reply = await h.channels.replyOf("execute_reply", id);
    assert.equal(reply.content.status, "error");
    assert.equal(flushed, 1);
    assert.equal(textsOf(h.channels, id, "pending-on-barrier").length, 1);
  } finally {
    h.core.stopping();
  }
});
