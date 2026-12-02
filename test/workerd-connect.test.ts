// workerd creates its socket some time after it starts; on a loaded machine
// that can take longer than a fixed number of retries. The connect loop must
// keep trying until the start deadline, which the caller enforces, gives up.
import { test } from "node:test";
import assert from "node:assert/strict";
import { connectUntilStopped } from "../src/workerd-target.ts";

const NO_WAIT_MS = 0;

test("connectUntilStopped keeps retrying past 200 failures until a connect succeeds", async () => {
  let attempts = 0;
  const failuresBeforeSocketExists = 500;
  const channel = await connectUntilStopped(async () => {
    attempts++;
    if (attempts <= failuresBeforeSocketExists) throw Object.assign(new Error("connect ENOENT"), { code: "ENOENT" });
    return "connected";
  }, () => false, NO_WAIT_MS);
  assert.equal(channel, "connected");
  assert.equal(attempts, failuresBeforeSocketExists + 1);
});

test("connectUntilStopped rethrows the last error once stopped", async () => {
  let attempts = 0;
  const stopAfter = 3;
  await assert.rejects(
    connectUntilStopped(async () => {
      attempts++;
      throw new Error(`attempt ${attempts}`);
    }, () => attempts >= stopAfter, NO_WAIT_MS),
    /attempt 3/,
  );
  assert.equal(attempts, stopAfter);
});
