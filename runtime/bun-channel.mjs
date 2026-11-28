// The Bun target's side of the host connection (#7), in place of CDP.
//
// Bun's --inspect speaks the WebKit Inspector Protocol, which has no
// replMode, Runtime.addBinding or Runtime.terminateExecution, so the host
// doesn't drive Bun over an inspector. It sends requests as JSON lines over
// fd 3, a pipe only the host holds (there is no port to discover), and the
// cells are evaluated here, in-process, by evaluator.mjs. Replies, and the
// iopub messages that the CDP binding carries for other targets, go back the
// same way. stdout and stderr stay ordinary pipes, ordered against those
// messages by bootstrap.mjs's barrier markers.

import fs from "node:fs";
import { FrameReader, encodeFrame } from "./frames.mjs";
import { Atomics, Buffer, Int32Array, JSON, SharedArrayBuffer, String, Uint8Array, process } from "./primordials.mjs"; // BUNK-035

export const STDOUT_FD = 1;
export const STDERR_FD = 2;
const CHANNEL_FD = 3;
// Captured at load, like the primordials: a cell can patch the shared fs and Bun objects (BUNK-035).
const BunRef = globalThis.Bun;
const { writeSync } = fs;

/** Synchronous, like a CDP binding call, so output order is kept. */
export function writeAll(fd, text) {
  const bytes = typeof text === "string" ? Buffer.from(text) : Buffer.from(text.buffer, text.byteOffset, text.byteLength);
  for (let offset = 0; offset < bytes.length;) {
    try {
      offset += writeSync(fd, bytes, offset);
    } catch (err) {
      // The reader's side of the pipe is full; the fd may be non-blocking.
      if (err.code !== "EAGAIN") throw err;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1);
    }
  }
}

/**
 * Serves `handle` (see evaluator.mjs) over fd 3 and returns the raw writer
 * bootstrap.mjs sends its messages through: it takes a line of JSON. `ready`
 * is sent first, once the target can take requests.
 */
export function startChannel(handle, ready, fd = CHANNEL_FD, nonceOf = () => null) {
  const writeLine = (line) => writeAll(fd, line + "\n");
  const send = (message) => writeLine(JSON.stringify(message));

  // The host is trusted: a numeric binary field is honoured on any frame.
  const reader = new FrameReader((request) => request?.binary);
  const deliver = (chunk) => {
    for (const { msg: request, binary, dropped } of reader.push(chunk)) {
      if (dropped !== undefined) {
        writeAll(STDERR_FD, `[cdp-kernel] dropped a host request line of ${dropped} bytes: over the line limit\n`);
        continue;
      }
      if (request === undefined) {
        writeAll(STDERR_FD, "[cdp-kernel] dropped a host request line that is not JSON\n");
        continue;
      }
      if (binary !== null) request.binary = binary;
      handle(request).then(
        (reply) => {
          // A request with no id (the host's callReply) is not answered.
          if (reply === undefined && request.id === undefined) return;
          // BUNK-003: a reply's bytes (a checkpoint) follow its line in the same write.
          if (reply?.binary instanceof Uint8Array) {
            writeAll(fd, encodeFrame({ kind: "reply", id: request.id, ...reply, binary: reply.binary.length, nonce: nonceOf() }, reply.binary));
          } else send({ kind: "reply", id: request.id, ...reply, nonce: nonceOf() });
        },
        (err) => send({ kind: "reply", id: request.id, failure: String(err?.stack ?? err), nonce: nonceOf() }),
      );
    }
  };
  // Bun's native file stream, not fs.createReadStream: Bun's node:stream looks
  // up the global `process` while reading, so a cell's `const process = 1`
  // would stop every request (BUNK-035).
  const input = BunRef.file(fd).stream().getReader();
  const pump = async () => {
    for (;;) {
      const { value, done } = await input.read();
      // The host is gone; don't linger as an orphan.
      if (done) process.exit(0);
      deliver(value);
    }
  };
  pump().catch((err) => {
    writeAll(STDERR_FD, `[cdp-kernel] reading the host channel failed: ${String(err?.stack ?? err)}\n`);
    process.exit(1);
  });
  send({ kind: "ready", ...ready });
  return writeLine;
}
