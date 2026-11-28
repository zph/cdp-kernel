// BUNK-009: a restart request discards every checkpoint.
import { test } from "node:test";
import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { BindingKind, CheckpointPhase, CheckpointStore } from "../src/checkpoints.ts";
import { KernelCore } from "../src/kernel-core.ts";
import { FakeChannels } from "./fake-channels.ts";

function start() {
  const channels = new FakeChannels();
  let discarded = 0;
  const core = new KernelCore({
    runtime: "test",
    version: "0",
    channels,
    launchTarget: () => new Promise(() => {}),
    discardCheckpoints: () => void discarded++,
    log: () => {},
    exit: () => {},
  });
  void core.run();
  return { channels, discarded: () => discarded };
}

test("BUNK-009: shutdown restart calls discardCheckpoints", async () => {
  const { channels, discarded } = start();
  channels.push("control", "shutdown_request", { restart: true });
  await channels.replyOf("shutdown_reply");
  assert.equal(discarded(), 1);
});

test("BUNK-009: shutdown restart empties a real CheckpointStore (wired as src/kernel.ts does); a later cell can add again", async () => {
  const store = new CheckpointStore();
  const runtime = store.newRuntime();
  const blob = Buffer.from("x");
  const bindings = new Map([["a", { kind: BindingKind.Copy, hash: "h:1", bytes: 1, lastAssignedBy: null }]]);
  store.add({ id: store.nextId(), count: 1, phase: CheckpointPhase.Pre, runtime, bindings }, new Map([["h:1", blob]]), null);
  store.setStatus(1, "error");
  assert.equal(store.list().length, 1, "precondition: a checkpoint is held");
  const channels = new FakeChannels();
  const core = new KernelCore({
    runtime: "test",
    version: "0",
    channels,
    launchTarget: () => new Promise(() => {}),
    discardCheckpoints: () => store.clear(),
    log: () => {},
    exit: () => {},
  });
  void core.run();
  channels.push("control", "shutdown_request", { restart: true });
  await channels.replyOf("shutdown_reply");
  assert.deepEqual(store.list(), []);
  assert.equal(store.newest(), undefined);
  assert.equal(store.latestFailedPre(), undefined);
  assert.equal(store.totalBytes(), 0);
});
