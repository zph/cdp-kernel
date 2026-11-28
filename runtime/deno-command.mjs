// @ts-self-types="./deno-command.d.mts"
// `Deno.Command` and `Deno.ChildProcess` on Bun.spawn / Bun.spawnSync. (DENOC-008, 011, 020)
// Children stay in the runtime's process group (never `detached`, DENOC-011). The environment is
// always passed explicitly: Bun.spawn without `env` would use the startup environment, and Bun
// replaces where Deno merges (design D11).

import os from "node:os";
import { fileURLToPath } from "node:url";
import { DENO_ERRORS, mapSystemError } from "./deno-errors.mjs";

export const STDIO = Object.freeze({ piped: "piped", inherit: "inherit", null: "null" });
const BUN_STDIO = Object.freeze({ [STDIO.piped]: "pipe", [STDIO.inherit]: "inherit", [STDIO.null]: "ignore" });
/** The runtime's stdin is the kernel's control pipe, so a child must not inherit it. */
export const STDIN_INHERIT_AS = "ignore";
export const UNSUPPORTED_COMMAND_OPTIONS = Object.freeze(["uid", "gid", "windowsRawArguments"]);
const DEFAULT_SIGNAL = "SIGTERM";
const SIGNAL_EXIT_BASE = 128;
const PATH_KEY = "PATH";

function bunSpawnApi() {
  if (typeof Bun === "undefined") throw new Error("Deno.Command needs the Bun runtime (Bun.spawn is not available)");
  return Bun;
}

function stdioOption(name, value, fallback) {
  const chosen = value ?? fallback;
  if (!(chosen in BUN_STDIO)) throw new TypeError(`Deno.Command option '${name}' must be "piped", "inherit" or "null", not ${String(chosen)}`);
  return chosen;
}

function bunStdio(name, chosen) {
  return name === "stdin" && chosen === STDIO.inherit ? STDIN_INHERIT_AS : BUN_STDIO[chosen];
}

function signalNumber(signal) {
  const number = os.constants.signals[signal];
  if (number === undefined) throw new TypeError(`Invalid signal: ${signal}`);
  return number;
}

function notPiped(name) {
  return new TypeError(`Cannot get '${name}': '${name}' is not piped`);
}

function exitCodeOf(exitCode, signal) {
  return signal ? SIGNAL_EXIT_BASE + signalNumber(signal) : exitCode ?? 0;
}

function toStatus(code, signal) {
  return { success: code === 0 && !signal, code, signal: signal ?? null };
}

function toOutput(status, stdout, stderr) {
  const output = { ...status };
  for (const [name, bytes] of [["stdout", stdout], ["stderr", stderr]]) {
    Object.defineProperty(output, name, {
      enumerable: true,
      get() {
        if (bytes === undefined) throw notPiped(name);
        return bytes;
      },
    });
  }
  return output;
}

const asBytes = (buffer) => new Uint8Array(buffer.buffer ?? buffer, buffer.byteOffset ?? 0, buffer.byteLength);

function spawnError(err, cmd) {
  const mapped = mapSystemError(err);
  if (mapped === err) return err;
  const reason = mapped instanceof DENO_ERRORS.NotFound ? "entity not found" : err.message;
  const error = new (mapped.constructor)(`Failed to spawn '${cmd}': ${reason}`, { cause: err });
  error.code = err.code;
  return error;
}

export class ChildProcess {
  #proc;
  #stdio;
  #status;
  #stdin;

  constructor(proc, stdio, signal) {
    this.#proc = proc;
    this.#stdio = stdio;
    this.#status = proc.exited.then(() => {
      const signalCode = proc.signalCode ?? null;
      return toStatus(exitCodeOf(proc.exitCode, signalCode), signalCode);
    });
    if (signal) {
      const abort = () => this.#proc.kill(DEFAULT_SIGNAL);
      if (signal.aborted) abort();
      else {
        signal.addEventListener("abort", abort, { once: true });
        this.#status.finally(() => signal.removeEventListener("abort", abort));
      }
    }
  }

  get pid() {
    return this.#proc.pid;
  }

  get status() {
    return this.#status;
  }

  get stdin() {
    if (this.#stdio.stdin !== STDIO.piped) throw notPiped("stdin");
    this.#stdin ??= new WritableStream({
      write: (chunk) => {
        this.#proc.stdin.write(chunk);
      },
      close: () => this.#proc.stdin.end(),
    });
    return this.#stdin;
  }

  get stdout() {
    if (this.#stdio.stdout !== STDIO.piped) throw notPiped("stdout");
    return this.#proc.stdout;
  }

  get stderr() {
    if (this.#stdio.stderr !== STDIO.piped) throw notPiped("stderr");
    return this.#proc.stderr;
  }

  async output() {
    const collect = async (name) => {
      if (this.#stdio[name] !== STDIO.piped) return undefined;
      const stream = this.#proc[name];
      if (stream.locked) throw new TypeError(`Cannot collect output: '${name}' is locked`);
      return new Uint8Array(await new Response(stream).arrayBuffer());
    };
    const [stdout, stderr] = await Promise.all([collect("stdout"), collect("stderr")]);
    return toOutput(await this.#status, stdout, stderr);
  }

  kill(signo = DEFAULT_SIGNAL) {
    signalNumber(signo);
    if (this.#proc.exitCode !== null || this.#proc.signalCode !== null) {
      throw new TypeError("Child process has already terminated");
    }
    this.#proc.kill(signo);
  }

  ref() {
    this.#proc.ref();
  }

  unref() {
    this.#proc.unref();
  }

  [Symbol.asyncDispose]() {
    if (this.#proc.exitCode === null && this.#proc.signalCode === null) this.#proc.kill(DEFAULT_SIGNAL);
    return this.#status.then(() => undefined);
  }
}

export class Command {
  #command;
  #options;

  constructor(command, options = {}) {
    this.#command = command instanceof URL ? fileURLToPath(command) : String(command);
    this.#options = options;
  }

  #prepare(defaults) {
    const options = this.#options;
    for (const name of UNSUPPORTED_COMMAND_OPTIONS) {
      if (options[name] !== undefined) {
        throw new TypeError(`Deno.Command option '${name}' is not supported on the Bun kernel`);
      }
    }
    const stdio = {
      stdin: stdioOption("stdin", options.stdin, defaults.stdin),
      stdout: stdioOption("stdout", options.stdout, defaults.stdout),
      stderr: stdioOption("stderr", options.stderr, defaults.stderr),
    };
    const env = options.clearEnv ? { ...options.env } : { ...process.env, ...options.env };
    // DENOC-008 N15: with a cleared env and no PATH there is nothing to search
    if (options.clearEnv && !(PATH_KEY in env) && !this.#command.includes("/")) {
      throw new Error(`Failed to spawn '${this.#command}': no path to search and provided name is not an absolute path`);
    }
    const cwd = options.cwd instanceof URL ? fileURLToPath(options.cwd) : options.cwd;
    return { stdio, env, cwd, cmd: [this.#command, ...(options.args ?? []).map(String)] };
  }

  spawn() {
    const { stdio, env, cwd, cmd } = this.#prepare({ stdin: STDIO.inherit, stdout: STDIO.inherit, stderr: STDIO.inherit });
    return this.#start(stdio, { cmd, cwd, env });
  }

  #start(stdio, { cmd, cwd, env }) {
    try {
      const proc = bunSpawnApi().spawn({
        cmd,
        cwd,
        env,
        stdin: bunStdio("stdin", stdio.stdin),
        stdout: bunStdio("stdout", stdio.stdout),
        stderr: bunStdio("stderr", stdio.stderr),
      });
      return new ChildProcess(proc, stdio, this.#options.signal);
    } catch (err) {
      throw spawnError(err, this.#command);
    }
  }

  async output() {
    const { stdio, env, cwd, cmd } = this.#prepare({ stdin: STDIO.inherit, stdout: STDIO.piped, stderr: STDIO.piped });
    return this.#start(stdio, { cmd, cwd, env }).output();
  }

  outputSync() {
    const { stdio, env, cwd, cmd } = this.#prepare({ stdin: STDIO.inherit, stdout: STDIO.piped, stderr: STDIO.piped });
    if (stdio.stdin === STDIO.piped) {
      throw new TypeError("Piped stdin is not supported for this function, use 'Deno.Command.spawn()' instead");
    }
    let result;
    try {
      result = bunSpawnApi().spawnSync({
        cmd,
        cwd,
        env,
        stdin: bunStdio("stdin", stdio.stdin),
        stdout: bunStdio("stdout", stdio.stdout),
        stderr: bunStdio("stderr", stdio.stderr),
      });
    } catch (err) {
      throw spawnError(err, this.#command);
    }
    const signal = result.signalCode ?? null;
    const status = toStatus(exitCodeOf(result.exitCode, signal), signal);
    const bytes = (name) => (stdio[name] === STDIO.piped ? asBytes(result[name]) : undefined);
    return toOutput(status, bytes("stdout"), bytes("stderr"));
  }
}
