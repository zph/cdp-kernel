// A stand-in for bun in BunTarget tests (BUNK-022): it speaks just enough of
// the fd 3 channel to start, then on `eval` writes a gated marker to stdout,
// never sends the message that marker announces, and exits. With
// FAKE_BUN_MODE=exit-on-ping it instead leaves eval unanswered and exits when
// pinged, as a runtime dying during an interrupt's ping would (BUNK-018).
import fs from "node:fs";

const CHANNEL_FD = 3;
const EXIT_CODE = 1;
const EXIT_ON_PING = process.env.FAKE_BUN_MODE === "exit-on-ping";
let nonce = "";
let buffer = "";
const reply = (msg) => fs.writeSync(CHANNEL_FD, JSON.stringify(msg) + "\n");
fs.createReadStream(null, { fd: CHANNEL_FD, autoClose: false, encoding: "utf8" }).on("data", (chunk) => {
  buffer += chunk;
  for (let nl = buffer.indexOf("\n"); nl !== -1; nl = buffer.indexOf("\n")) {
    const request = JSON.parse(buffer.slice(0, nl));
    buffer = buffer.slice(nl + 1);
    if (request.op === "hello") {
      nonce = request.nonce;
      reply({ kind: "reply", id: request.id, nonce });
    } else if (EXIT_ON_PING && request.op === "ping") {
      process.exit(EXIT_CODE);
    } else if (EXIT_ON_PING && request.op === "eval") {
      // Left unanswered: the cell runs until the runtime dies.
    } else if (request.op === "eval") {
      fs.writeSync(1, `partial output\x1b[cdpk:${nonce}:1m]\x1bafter the marker`);
      process.exit(EXIT_CODE);
    } else {
      reply({ kind: "reply", id: request.id, nonce });
    }
  }
});
// DENOC-022: a compat runtime reports the Bun it runs on; a test sets it through the stand-in's environment.
const REPORTED_BUN = process.env.FAKE_BUN_REPORTS_BUN;
reply({ kind: "ready", versions: { runtime: "fake", engine: "fake", ...(REPORTED_BUN === undefined ? {} : { bun: REPORTED_BUN }) } });
