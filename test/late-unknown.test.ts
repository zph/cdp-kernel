// BUNK-026: output that carries no cell is held for the next non-silent cell,
// under a line saying its cell is unknown.
import { test } from "node:test";
import assert from "node:assert/strict";
import { KernelCore } from "../src/kernel-core.ts";
import type { TargetEvents } from "../src/target-api.ts";
import { FakeChannels } from "./fake-channels.ts";
import { fakeTarget, ok } from "./fake-target.ts";

const UNKNOWN_LINE = /output from an unknown cell/;
const BACKGROUND = "background\n";
const IN_CELL = "in-cell\n";

function harness(onEvaluate: (events: TargetEvents, code: string) => void = () => {}) {
  const channels = new FakeChannels();
  let events: TargetEvents | undefined;
  const base = fakeTarget(async (script) => (onEvaluate(events!, script), ok));
  const target = Object.assign(base, { holdsLateOutput: true });
  const core = new KernelCore({
    runtime: "test", version: "0", channels, log: () => {}, exit: () => {},
    launchTarget: async (e) => ((events = e), target),
  });
  void core.run();
  return { channels, core, events: () => events! };
}

const streamsOf = (channels: FakeChannels, parentId: string) =>
  channels.published.filter((m) => m.header.msg_type === "stream" && m.parentHeader.msg_id === parentId)
    .map((m) => String(m.content.text)).join("");

async function idleStatusOf(channels: FakeChannels, parentId: string): Promise<void> {
  while (!channels.published.some((m) => m.header.msg_type === "status" && m.parentHeader.msg_id === parentId && m.content.execution_state === "idle")) {
    await new Promise((r) => setTimeout(r, 0));
  }
}

async function runCell(h: ReturnType<typeof harness>, code: string, content: Record<string, unknown> = {}): Promise<string> {
  const id = h.channels.push("shell", "execute_request", { code, ...content });
  await h.channels.replyOf("execute_reply", id);
  return id;
}

test("BUNK-026: output while idle after a comm_msg is not credited to the comm and is replayed under the unknown-cell line", async () => {
  const h = harness();
  try {
    const first = await runCell(h, "first");
    const comm = h.channels.push("shell", "comm_msg", { comm_id: "c", data: {} });
    await idleStatusOf(h.channels, comm);
    h.events().stream("stdout", BACKGROUND);
    assert.equal(streamsOf(h.channels, comm), "", "not published under the comm's parent");
    assert.equal(streamsOf(h.channels, first), BACKGROUND, "published under the last cell's parent");
    const next = await runCell(h, "next");
    const replay = streamsOf(h.channels, next);
    assert.match(replay, UNKNOWN_LINE);
    assert.ok(replay.includes(BACKGROUND));
  } finally {
    h.core.stopping();
  }
});

test("BUNK-026: output during a silent execute is not credited only to it and is replayed at the next non-silent cell", async () => {
  const h = harness((events, code) => {
    if (code.includes("quiet")) events.stream("stdout", BACKGROUND);
  });
  try {
    const first = await runCell(h, "first");
    const silent = await runCell(h, "quiet", { silent: true });
    assert.equal(streamsOf(h.channels, silent), "", "not published under the silent request's parent");
    assert.equal(streamsOf(h.channels, first), BACKGROUND);
    const next = await runCell(h, "next");
    const replay = streamsOf(h.channels, next);
    assert.match(replay, UNKNOWN_LINE);
    assert.ok(replay.includes(BACKGROUND));
  } finally {
    h.core.stopping();
  }
});

for (const [request, reply] of [["complete_request", "complete_reply"], ["inspect_request", "inspect_reply"]] as const) {
  test(`BUNK-026: output during a ${request} is replayed at the next non-silent cell`, async () => {
    const channels = new FakeChannels();
    let events: TargetEvents | undefined;
    const base = fakeTarget(async () => ok);
    base.propertyNames = async () => (events!.stream("stdout", BACKGROUND), []);
    base.lexicalNames = async () => [];
    base.inspect = async () => (events!.stream("stdout", BACKGROUND), null);
    const target = Object.assign(base, { holdsLateOutput: true });
    const core = new KernelCore({
      runtime: "test", version: "0", channels, log: () => {}, exit: () => {},
      launchTarget: async (e) => ((events = e), target),
    });
    void core.run();
    const h = { channels, core, events: () => events! };
    try {
      await runCell(h, "first");
      const id = channels.push("shell", request, { code: "Math.ma", cursor_pos: 7, detail_level: 0 });
      await channels.replyOf(reply, id);
      assert.equal(streamsOf(channels, id), "", `not published under the ${request}'s parent`);
      const next = await runCell(h, "next");
      const replayed = streamsOf(channels, next);
      assert.match(replayed, UNKNOWN_LINE);
      assert.ok(replayed.includes(BACKGROUND));
    } finally {
      core.stopping();
    }
  });
}

test("BUNK-026: output during a non-silent cell goes to that cell and is not replayed", async () => {
  const h = harness((events, code) => {
    if (code.includes("loud")) events.stream("stdout", IN_CELL);
  });
  try {
    const loud = await runCell(h, "loud");
    assert.equal(streamsOf(h.channels, loud), IN_CELL);
    const next = await runCell(h, "next");
    assert.equal(streamsOf(h.channels, next), "", "no replay in the next cell");
  } finally {
    h.core.stopping();
  }
});

test("BUNK-024 BUNK-026: an owned stream event during a silent execute goes to that request's parent and is not replayed", async () => {
  const h = harness((events, code) => {
    if (code.includes("quiet")) (events.stream as (n: "stdout", t: string, owned?: boolean) => void)("stdout", IN_CELL, true);
  });
  try {
    await runCell(h, "first");
    const silent = await runCell(h, "quiet", { silent: true });
    assert.equal(streamsOf(h.channels, silent), IN_CELL);
    const next = await runCell(h, "next");
    assert.equal(streamsOf(h.channels, next), "", "no replay in the next cell");
  } finally {
    h.core.stopping();
  }
});
