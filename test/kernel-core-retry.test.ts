// BUNK-032: a cell starting with `{` is tried as an object literal first. If
// that form fails at runtime, the error is the cell's: the code must not run a
// second time as a block. Only a syntax error in the wrapped form falls back.
import { test } from "node:test";
import assert from "node:assert/strict";
import { KernelCore } from "../src/kernel-core.ts";
import { CellSyntaxError } from "../src/transform.ts";
import { FakeChannels } from "./fake-channels.ts";
import { failure, fakeTarget, ok } from "./fake-target.ts";

function start(target: ReturnType<typeof fakeTarget>) {
  const channels = new FakeChannels();
  const core = new KernelCore({ runtime: "test", version: "0", channels, launchTarget: async () => target, log: () => {}, exit: () => {} });
  void core.run();
  return { channels, core };
}

test("BUNK-032: an object-literal cell that fails at runtime is evaluated once and reports one error", async () => {
  const target = fakeTarget(async () => failure("boom"));
  const { channels, core } = start(target);
  try {
    const id = channels.push("shell", "execute_request", { code: "{ a: sideEffect() }", silent: false });
    assert.equal((await channels.replyOf("execute_reply", id)).content.status, "error");
    assert.equal(target.evaluated.length, 1);
    assert.equal(channels.published.filter((m) => m.header.msg_type === "error" && m.parentHeader.msg_id === id).length, 1);
  } finally {
    core.stopping();
  }
});

test("BUNK-032: a cell whose wrapped form is a syntax error still runs as written", async () => {
  const target = fakeTarget(async () => ok, (code) => {
    if (code.startsWith("({")) throw new CellSyntaxError("not an object literal");
    return code;
  });
  const { channels, core } = start(target);
  try {
    const id = channels.push("shell", "execute_request", { code: "{ let a = 1 }", silent: false });
    assert.equal((await channels.replyOf("execute_reply", id)).content.status, "ok");
    assert.equal(target.evaluated.length, 1);
    assert.ok(target.evaluated[0].startsWith("{ let a = 1 }"));
  } finally {
    core.stopping();
  }
});
