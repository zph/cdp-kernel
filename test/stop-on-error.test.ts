// BUNK-034: stop_on_error aborts every execute_request that reached the kernel
// before the failed cell's reply, including ones still in the socket layer's
// queue (read but not yet handed to the shell loop) when the cell failed.
import { test } from "node:test";
import assert from "node:assert/strict";
import { KernelCore } from "../src/kernel-core.ts";
import { FakeChannels } from "./fake-channels.ts";
import { failure, fakeTarget, ok } from "./fake-target.ts";

test("BUNK-034: requests still queued in the channel layer when a cell fails are aborted", async () => {
  const channels = new FakeChannels();
  let fail = () => {};
  const failed = new Promise<void>((r) => (fail = r));
  const target = fakeTarget(async (script) => {
    if (script.includes("first")) {
      await failed;
      return failure("first fails");
    }
    return ok;
  });
  const core = new KernelCore({ runtime: "test", version: "0", channels, launchTarget: async () => target, log: () => {}, exit: () => {} });
  void core.run();
  try {
    const first = channels.push("shell", "execute_request", { code: "first", silent: false, stop_on_error: true });
    while (!target.evaluated.some((s) => s.includes("first"))) await new Promise((r) => setImmediate(r));
    channels.pauseShell();
    const queued = [channels.push("shell", "execute_request", { code: "second" }), channels.push("shell", "execute_request", { code: "third" })];
    fail();
    assert.equal((await channels.replyOf("execute_reply", first)).content.status, "error");
    channels.resumeShell();
    for (const id of queued) assert.equal((await channels.replyOf("execute_reply", id)).content.status, "aborted");
    assert.ok(!target.evaluated.some((s) => s.includes("second") || s.includes("third")), "a queued cell ran");
  } finally {
    core.stopping();
  }
});
