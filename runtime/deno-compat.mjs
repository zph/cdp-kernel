// @ts-self-types="./deno-compat.d.mts"
// An opt-in `Deno` namespace for Node targets, so notebooks written for
// `deno jupyter` keep working: Deno.jupyter plus the file, env and process
// APIs notebooks commonly reach for, implemented on Node's.
//
// Opt-in because libraries feature-detect Deno with `typeof Deno`; with a
// shim installed they take their Deno code paths, which may call APIs not
// covered here (Deno.serve, Deno.Command, Deno.openKv, permissions...).
// Uncovered APIs are simply absent rather than throwing on access, so
// feature checks like `typeof Deno.serve === "function"` still work. The
// error from calling one says so instead (explainMissing, #172).

import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import tty from "node:tty";
import { fileURLToPath, pathToFileURL } from "node:url";
import util from "node:util";
import { Command as DefaultCommand, ChildProcess } from "./deno-command.mjs";
import { DENO_ERRORS, mapSystemError } from "./deno-errors.mjs";
import { DENO_MEMBER_KINDS, DENO_MEMBERS, DENO_ORACLE_VERSION } from "./deno-members.mjs";

class NotFound extends Error {
  name = "NotFound";
}
class AlreadyExists extends Error {
  name = "AlreadyExists";
}
class PermissionDenied extends Error {
  name = "PermissionDenied";
}
class IsADirectory extends Error {
  name = "IsADirectory";
}
class NotADirectory extends Error {
  name = "NotADirectory";
}

const ERRNO_TO_ERROR = {
  ENOENT: NotFound,
  EEXIST: AlreadyExists,
  EACCES: PermissionDenied,
  EPERM: PermissionDenied,
  EISDIR: IsADirectory,
  ENOTDIR: NotADirectory,
};

/** Rethrows Node fs errors as the Deno.errors class Deno would use. */
export function denoError(err) {
  const Ctor = err && ERRNO_TO_ERROR[err.code];
  if (!Ctor) return err;
  const mapped = new Ctor(err.message, { cause: err });
  mapped.code = err.code;
  return mapped;
}

function sync(fn) {
  return (...args) => {
    try {
      return fn(...args);
    } catch (err) {
      throw denoError(err);
    }
  };
}

function async(fn) {
  return async (...args) => {
    try {
      return await fn(...args);
    } catch (err) {
      throw denoError(err);
    }
  };
}

const toPath = (p) => (p instanceof URL ? p : String(p));

function fileInfo(stats) {
  return {
    isFile: stats.isFile(),
    isDirectory: stats.isDirectory(),
    isSymlink: stats.isSymbolicLink(),
    size: stats.size,
    mtime: stats.mtime,
    atime: stats.atime,
    birthtime: stats.birthtime,
    mode: stats.mode,
    uid: stats.uid,
    gid: stats.gid,
  };
}

function dirEntry(dirent) {
  return {
    name: dirent.name,
    isFile: dirent.isFile(),
    isDirectory: dirent.isDirectory(),
    isSymlink: dirent.isSymbolicLink(),
  };
}

const writeFlag = (options) => (options?.append ? "a" : options?.createNew ? "wx" : "w");

const OS_NAMES = { darwin: "darwin", linux: "linux", win32: "windows", freebsd: "freebsd" };
const ARCH_NAMES = { arm64: "aarch64", x64: "x86_64" };

const MEMBERS_DOC = "https://cdp-kernel.org/docs/jupyter-api#notebooks-written-for-deno";

/**
 * Adds the cause to V8's "Deno.serve is not a function" when `shim` lacks
 * that member (#172), or returns `message` unchanged.
 */
export function explainMissing(message, shim) {
  return message.replace(/\b(Deno\.([\w$]+)) is not a (?:function|constructor)\b/, (all, expr, name) =>
    name in shim ? all : `${all}: ${expr} is not implemented by cdp-kernel's --deno-compat namespace (see ${MEMBERS_DOC})`
  );
}

function createNodeShim({ jupyter }) {
  return {
    jupyter,
    version: { deno: "0.0.0-cdp-kernel", v8: process.versions.v8, typescript: "5" },
    build: {
      os: OS_NAMES[process.platform] ?? process.platform,
      arch: ARCH_NAMES[process.arch] ?? process.arch,
      target: `${ARCH_NAMES[process.arch] ?? process.arch}-node-${process.platform}`,
    },
    errors: { NotFound, AlreadyExists, PermissionDenied, IsADirectory, NotADirectory },
    pid: process.pid,
    args: process.argv.slice(2),
    noColor: Boolean(process.env.NO_COLOR),
    execPath: () => process.execPath,
    cwd: () => process.cwd(),
    chdir: sync((dir) => process.chdir(toPath(dir))),
    exit: (code) => process.exit(code),
    env: {
      get: (key) => process.env[key],
      set: (key, value) => {
        process.env[key] = value;
      },
      delete: (key) => {
        delete process.env[key];
      },
      has: (key) => Object.hasOwn(process.env, key),
      toObject: () => Object.assign(Object.create(null), process.env),
    },
    inspect: (value, options) => util.inspect(value, options),

    readTextFile: async((p) => fsp.readFile(toPath(p), "utf8")),
    readTextFileSync: sync((p) => fs.readFileSync(toPath(p), "utf8")),
    readFile: async(async (p) => new Uint8Array(await fsp.readFile(toPath(p)))),
    readFileSync: sync((p) => new Uint8Array(fs.readFileSync(toPath(p)))),
    writeTextFile: async((p, data, options) => fsp.writeFile(toPath(p), data, { flag: writeFlag(options) })),
    writeTextFileSync: sync((p, data, options) => fs.writeFileSync(toPath(p), data, { flag: writeFlag(options) })),
    writeFile: async((p, data, options) => fsp.writeFile(toPath(p), data, { flag: writeFlag(options) })),
    writeFileSync: sync((p, data, options) => fs.writeFileSync(toPath(p), data, { flag: writeFlag(options) })),
    async *readDir(p) {
      let entries;
      try {
        entries = await fsp.readdir(toPath(p), { withFileTypes: true });
      } catch (err) {
        throw denoError(err);
      }
      for (const entry of entries) yield dirEntry(entry);
    },
    readDirSync: sync((p) => fs.readdirSync(toPath(p), { withFileTypes: true }).map(dirEntry)),
    stat: async(async (p) => fileInfo(await fsp.stat(toPath(p)))),
    statSync: sync((p) => fileInfo(fs.statSync(toPath(p)))),
    lstat: async(async (p) => fileInfo(await fsp.lstat(toPath(p)))),
    lstatSync: sync((p) => fileInfo(fs.lstatSync(toPath(p)))),
    mkdir: async((p, options) => fsp.mkdir(toPath(p), { recursive: options?.recursive ?? false }).then(() => {})),
    mkdirSync: sync((p, options) => {
      fs.mkdirSync(toPath(p), { recursive: options?.recursive ?? false });
    }),
    remove: async((p, options) => fsp.rm(toPath(p), { recursive: options?.recursive ?? false })),
    removeSync: sync((p, options) => fs.rmSync(toPath(p), { recursive: options?.recursive ?? false })),
    rename: async((from, to) => fsp.rename(toPath(from), toPath(to))),
    renameSync: sync((from, to) => fs.renameSync(toPath(from), toPath(to))),
    realPath: async((p) => fsp.realpath(toPath(p))),
    // The native call, like fsp.realpath above: the JavaScript one leaves
    // Windows 8.3 names (RUNNER~1) unexpanded, so the two disagreed (#32).
    realPathSync: sync((p) => fs.realpathSync.native(toPath(p))),
    makeTempDir: async((options) =>
      fsp.mkdtemp(path.join(options?.dir ?? os.tmpdir(), options?.prefix ?? "deno-"))
    ),
    makeTempDirSync: sync((options) =>
      fs.mkdtempSync(path.join(options?.dir ?? os.tmpdir(), options?.prefix ?? "deno-"))
    ),
    makeTempFile: async(async (options) => {
      const dir = await fsp.mkdtemp(path.join(options?.dir ?? os.tmpdir(), "deno-"));
      const file = path.join(dir, `${options?.prefix ?? ""}tmp${options?.suffix ?? ""}`);
      await fsp.writeFile(file, "");
      return file;
    }),
    stdout: {
      write: (bytes) => new Promise((resolve) => process.stdout.write(bytes, () => resolve(bytes.length))),
      writeSync: (bytes) => (process.stdout.write(bytes), bytes.length),
    },
    stderr: {
      write: (bytes) => new Promise((resolve) => process.stderr.write(bytes, () => resolve(bytes.length))),
      writeSync: (bytes) => (process.stderr.write(bytes), bytes.length),
    },
  };
}

// ---------------------------------------------------------------------------------------------
// The Bun compat shim (DENOC-008, 009, 012, 020): Deno 2.1.10 semantics, verified member by member by
// test/deno-diff against the oracle Deno, plus throwing stubs for every other oracle member (D7).

export const SHIM_TARGET = Object.freeze({ node: "node", bunCompat: "bun-compat" });
export const NOT_SUPPORTED_SUFFIX = "is not supported on the Bun kernel";

const TYPESCRIPT_VERSION = "5.6.2";
const TEMP_NAME_HEX_BYTES = 8;
const TEMP_FILE_MODE = 0o600;
const TEMP_DIR_MODE = 0o700;
const MAX_TEMP_ATTEMPTS = 100;
const DEFAULT_FILE_MODE = 0o666;
const READ_CHUNK_BYTES = 64 * 1024;
const BAD_RESOURCE_MESSAGE = "Bad resource ID";
const NO_OPEN_OPTIONS_MESSAGE = "'options' requires at least one option to be true";
const NOT_A_TTY_MESSAGE = "Inappropriate ioctl for device (os error 25)";
const INSPECT_DEFAULT_DEPTH = 4;
const STD_FD = Object.freeze({ stdin: 0, stdout: 1, stderr: 2 });
const SEEK_MODE = Object.freeze({ Start: 0, Current: 1, End: 2 });
const PERMISSION_STATE = Object.freeze({ granted: "granted", prompt: "prompt", denied: "denied" });
const PERMISSION_NAMES = Object.freeze(["read", "write", "net", "env", "sys", "run", "ffi"]);
const BUILD_BY_PLATFORM = Object.freeze({
  darwin: { os: "darwin", vendor: "apple", env: undefined, triple: (arch) => `${arch}-apple-darwin` },
  linux: { os: "linux", vendor: "unknown", env: "gnu", triple: (arch) => `${arch}-unknown-linux-gnu` },
  win32: { os: "windows", vendor: "pc", env: "msvc", triple: (arch) => `${arch}-pc-windows-msvc` },
});
const ILLEGAL_CONSTRUCTOR = "Illegal constructor";

const stubs = new WeakSet();

function notSupported(member) {
  return new DENO_ERRORS.NotSupported(`Deno.${member} ${NOT_SUPPORTED_SUFFIX}`);
}

function makeStub(member, kind) {
  const name = member.slice(member.lastIndexOf(".") + 1);
  const fail = () => {
    throw notSupported(member);
  };
  let stub;
  if (kind === "class") stub = { [name]: class { constructor() { fail(); } } }[name];
  else stub = { [name]: function () { fail(); } }[name];
  stubs.add(stub);
  return stub;
}

function findDescriptor(target, name) {
  for (let holder = target; holder != null && holder !== Object.prototype; holder = Object.getPrototypeOf(holder)) {
    const desc = Object.getOwnPropertyDescriptor(holder, name);
    if (desc) return desc;
  }
  return undefined;
}

function resolveParent(root, parts) {
  let target = root;
  for (const part of parts.slice(0, -1)) target = target?.[part];
  return target;
}

/** Adds a throwing stub for every oracle member the shim does not define (D7). */
function installStubs(shim) {
  const byDepth = [...DENO_MEMBERS].sort((a, b) => a.split(".").length - b.split(".").length);
  for (const member of byDepth) {
    const parts = member.split(".");
    const last = parts[parts.length - 1];
    const parent = resolveParent(shim, parts);
    if (parent == null || findDescriptor(parent, last) !== undefined) continue;
    const kind = DENO_MEMBER_KINDS[member];
    const enumerable = !parts.includes("prototype");
    if (kind === "object") {
      Object.defineProperty(parent, last, { value: {}, enumerable, configurable: true, writable: true });
    } else if (kind === "getter") {
      Object.defineProperty(parent, last, { get: makeStub(member, "function"), enumerable, configurable: true });
    } else {
      Object.defineProperty(parent, last, { value: makeStub(member, kind), enumerable, configurable: true, writable: true });
    }
  }
}

/** The member paths (from `members`, default the oracle's) that `shim` really implements, not stubs. */
export function realMemberPaths(shim, members = DENO_MEMBERS) {
  return members.filter((member) => {
    const parts = member.split(".");
    const parent = resolveParent(shim, parts);
    const desc = parent == null ? undefined : findDescriptor(parent, parts[parts.length - 1]);
    return desc !== undefined && !stubs.has(desc.value) && !stubs.has(desc.get);
  });
}

const systemSync = (fn) => (...args) => {
  try {
    return fn(...args);
  } catch (err) {
    throw mapSystemError(err);
  }
};
const systemAsync = (fn) => async (...args) => {
  try {
    return await fn(...args);
  } catch (err) {
    throw mapSystemError(err);
  }
};

function fsPath(p) {
  if (p instanceof URL) {
    if (p.protocol !== "file:") throw new TypeError(`Expected a file: URL, got ${p.protocol}`);
    return fileURLToPath(p);
  }
  return String(p);
}

/** Deno 2.1.10 lists `ino` before `mode` in the sync calls and after it in the async ones. */
function bunFileInfo(stats, { sync = false } = {}) {
  const identity = sync ? { ino: stats.ino, mode: stats.mode } : { mode: stats.mode, ino: stats.ino };
  return {
    isFile: stats.isFile(),
    isDirectory: stats.isDirectory(),
    isSymlink: stats.isSymbolicLink(),
    size: stats.size,
    mtime: stats.mtime,
    atime: stats.atime,
    birthtime: stats.birthtime,
    ctime: stats.ctime,
    dev: stats.dev,
    ...identity,
    nlink: stats.nlink,
    uid: stats.uid,
    gid: stats.gid,
    rdev: stats.rdev,
    blksize: stats.blksize,
    blocks: stats.blocks,
    isBlockDevice: stats.isBlockDevice(),
    isCharDevice: stats.isCharacterDevice(),
    isFifo: stats.isFIFO(),
    isSocket: stats.isSocket(),
  };
}

const bunDirEntry = (dirent) => ({
  name: dirent.name,
  isFile: dirent.isFile(),
  isDirectory: dirent.isDirectory(),
  isSymlink: dirent.isSymbolicLink(),
});

const asUint8Array = (buffer) => new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
const decodeText = (buffer) => new TextDecoder().decode(buffer);

function writeFlags(options) {
  const C = fs.constants;
  const create = options?.create ?? true;
  let flags = C.O_WRONLY | (options?.append ? C.O_APPEND : C.O_TRUNC);
  if (options?.createNew) flags |= C.O_CREAT | C.O_EXCL;
  else if (create) flags |= C.O_CREAT;
  return flags;
}

function openFlags(options) {
  const C = fs.constants;
  if (options === undefined) return C.O_RDONLY;
  const { read, write, append, truncate, create, createNew } = options;
  if (!(read || write || append || truncate || create || createNew)) throw new Error(NO_OPEN_OPTIONS_MESSAGE);
  const canWrite = Boolean(write || append || truncate || create || createNew);
  let flags = read && canWrite ? C.O_RDWR : canWrite ? C.O_WRONLY : C.O_RDONLY;
  if (append) flags |= C.O_APPEND;
  if (truncate) flags |= C.O_TRUNC;
  if (createNew) flags |= C.O_CREAT | C.O_EXCL;
  else if (create) flags |= C.O_CREAT;
  return flags;
}

const toBytes = (data) => (typeof data === "string" ? new TextEncoder().encode(data) : data);

async function writeAllAsync(handle, data) {
  if (data instanceof ReadableStream) {
    for await (const chunk of data) await handle.write(toBytes(chunk));
  } else {
    await handle.write(toBytes(data));
  }
}

function writeBytesSync(p, data, options) {
  const fd = fs.openSync(fsPath(p), writeFlags(options), options?.mode ?? DEFAULT_FILE_MODE);
  try {
    const bytes = toBytes(data);
    let written = 0;
    while (written < bytes.length) written += fs.writeSync(fd, bytes, written);
  } finally {
    fs.closeSync(fd);
  }
}

async function writeBytes(p, data, options) {
  const handle = await fsp.open(fsPath(p), writeFlags(options), options?.mode ?? DEFAULT_FILE_MODE);
  try {
    await writeAllAsync(handle, data);
  } finally {
    await handle.close();
  }
}

const randomSuffix = () => crypto.randomBytes(TEMP_NAME_HEX_BYTES).toString("hex");
const tempBase = (options) => options?.dir ?? (process.env.TMPDIR || os.tmpdir());
const tempName = (options) => path.join(tempBase(options), `${options?.prefix ?? ""}${randomSuffix()}${options?.suffix ?? ""}`);

/** Creates `prefix + 16 hex + suffix` with `create`, retrying on a name clash. */
async function makeTemp(options, create) {
  for (let attempt = 0; ; attempt++) {
    const candidate = tempName(options);
    try {
      await create(candidate);
      return candidate;
    } catch (err) {
      if (err?.code !== "EEXIST" || attempt >= MAX_TEMP_ATTEMPTS) throw err;
    }
  }
}

function makeTempSync(options, create) {
  for (let attempt = 0; ; attempt++) {
    const candidate = tempName(options);
    try {
      create(candidate);
      return candidate;
    } catch (err) {
      if (err?.code !== "EEXIST" || attempt >= MAX_TEMP_ATTEMPTS) throw err;
    }
  }
}

const callbackToPromise = (fn, ...args) =>
  new Promise((resolve, reject) => fn(...args, (err, result) => (err ? reject(err) : resolve(result))));

class FsFile {
  #fd;
  #position = 0;
  #seekable;
  #append;
  #readable;
  #writable;

  constructor(fd, { append = false } = {}) {
    this.#fd = fd;
    this.#append = append;
    this.#seekable = fs.fstatSync(fd).isFile();
  }

  #open() {
    if (this.#fd === null) throw new DENO_ERRORS.BadResource(BAD_RESOURCE_MESSAGE);
    return this.#fd;
  }

  #readAt() {
    return this.#seekable ? this.#position : null;
  }

  readSync(buffer) {
    const fd = this.#open();
    if (buffer.length === 0) return 0;
    const read = systemSync(fs.readSync)(fd, buffer, 0, buffer.length, this.#readAt());
    if (this.#seekable) this.#position += read;
    return read === 0 ? null : read;
  }

  async read(buffer) {
    const fd = this.#open();
    if (buffer.length === 0) return 0;
    const read = await systemAsync(callbackToPromise)(fs.read, fd, buffer, 0, buffer.length, this.#readAt());
    if (this.#seekable) this.#position += read;
    return read === 0 ? null : read;
  }

  writeSync(data) {
    const fd = this.#open();
    const written = systemSync(fs.writeSync)(fd, data, 0, data.length, this.#append || !this.#seekable ? null : this.#position);
    if (this.#seekable) this.#position = this.#append ? fs.fstatSync(fd).size : this.#position + written;
    return written;
  }

  async write(data) {
    const fd = this.#open();
    const written = await systemAsync(callbackToPromise)(fs.write, fd, data, 0, data.length, this.#append || !this.#seekable ? null : this.#position);
    if (this.#seekable) this.#position = this.#append ? fs.fstatSync(fd).size : this.#position + written;
    return written;
  }

  seekSync(offset, whence) {
    const fd = this.#open();
    const base = whence === SEEK_MODE.Start ? 0 : whence === SEEK_MODE.Current ? this.#position : fs.fstatSync(fd).size;
    this.#position = base + Number(offset);
    return this.#position;
  }

  async seek(offset, whence) {
    return this.seekSync(offset, whence);
  }

  statSync() {
    return bunFileInfo(systemSync(fs.fstatSync)(this.#open()), { sync: true });
  }

  async stat() {
    return bunFileInfo(systemSync(fs.fstatSync)(this.#open()));
  }

  truncateSync(length = 0) {
    systemSync(fs.ftruncateSync)(this.#open(), length);
  }

  async truncate(length = 0) {
    await systemAsync(callbackToPromise)(fs.ftruncate, this.#open(), length);
  }

  syncSync() {
    systemSync(fs.fsyncSync)(this.#open());
  }

  async sync() {
    await systemAsync(callbackToPromise)(fs.fsync, this.#open());
  }

  isTerminal() {
    return tty.isatty(this.#open());
  }

  close() {
    const fd = this.#open();
    this.#fd = null;
    fs.closeSync(fd);
  }

  get readable() {
    this.#readable ??= new ReadableStream({
      pull: async (controller) => {
        const chunk = new Uint8Array(READ_CHUNK_BYTES);
        const read = await this.read(chunk);
        if (read === null) {
          controller.close();
          if (this.#fd !== null) this.close();
        } else controller.enqueue(chunk.subarray(0, read));
      },
      cancel: () => {
        if (this.#fd !== null) this.close();
      },
    });
    return this.#readable;
  }

  get writable() {
    this.#writable ??= new WritableStream({
      write: async (chunk) => {
        let offset = 0;
        while (offset < chunk.length) offset += await this.write(chunk.subarray(offset));
      },
      close: () => {
        if (this.#fd !== null) this.close();
      },
    });
    return this.#writable;
  }

  [Symbol.dispose]() {
    if (this.#fd !== null) this.close();
  }
}

class TcpConn {
  #socket;
  #chunks = [];
  #ended = false;
  #failure = null;
  #wake = null;
  #readable;
  #writable;
  localAddr;
  remoteAddr;

  constructor(socket, transport) {
    this.#socket = socket;
    this.localAddr = transport === "unix" ? { path: socket.localAddress, transport } : { hostname: socket.localAddress, port: socket.localPort, transport };
    this.remoteAddr = transport === "unix" ? { path: socket.remoteAddress, transport } : { hostname: socket.remoteAddress, port: socket.remotePort, transport };
    const wake = () => {
      const resume = this.#wake;
      this.#wake = null;
      resume?.();
    };
    socket.on("data", (chunk) => {
      this.#chunks.push(chunk);
      wake();
    });
    socket.on("end", () => {
      this.#ended = true;
      wake();
    });
    socket.on("close", () => {
      this.#ended = true;
      wake();
    });
    socket.on("error", (err) => {
      this.#failure = mapSystemError(err);
      wake();
    });
  }

  async read(buffer) {
    if (buffer.length === 0) return 0;
    for (;;) {
      if (this.#chunks.length > 0) {
        const chunk = this.#chunks[0];
        const count = Math.min(buffer.length, chunk.length);
        buffer.set(chunk.subarray(0, count));
        if (count === chunk.length) this.#chunks.shift();
        else this.#chunks[0] = chunk.subarray(count);
        return count;
      }
      if (this.#failure) throw this.#failure;
      if (this.#ended) return null;
      await new Promise((resolve) => {
        this.#wake = resolve;
      });
    }
  }

  write(data) {
    return new Promise((resolve, reject) =>
      this.#socket.write(data, (err) => (err ? reject(mapSystemError(err)) : resolve(data.length)))
    );
  }

  close() {
    this.#socket.destroy();
  }

  setNoDelay(noDelay = true) {
    this.#socket.setNoDelay(noDelay);
    return null;
  }

  setKeepAlive(keepAlive = true) {
    this.#socket.setKeepAlive(keepAlive);
    return null;
  }

  get readable() {
    this.#readable ??= new ReadableStream({
      pull: async (controller) => {
        const chunk = new Uint8Array(READ_CHUNK_BYTES);
        const read = await this.read(chunk);
        if (read === null) controller.close();
        else controller.enqueue(chunk.subarray(0, read));
      },
      cancel: () => this.close(),
    });
    return this.#readable;
  }

  get writable() {
    this.#writable ??= new WritableStream({
      write: (chunk) => this.write(chunk).then(() => undefined),
      close: () => {
        this.#socket.end();
      },
    });
    return this.#writable;
  }

  [Symbol.dispose]() {
    this.close();
  }
}

function connect(options) {
  const transport = options.transport ?? "tcp";
  const target = transport === "unix" ? { path: options.path } : { host: options.hostname ?? "127.0.0.1", port: options.port };
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(target);
    socket.once("error", (err) => reject(mapSystemError(err)));
    socket.once("connect", () => {
      socket.removeAllListeners("error");
      resolve(new TcpConn(socket, transport));
    });
  });
}

function checkEnvKey(key) {
  if (key === "") throw new TypeError("Key is an empty string.");
  if (key.includes("=") || key.includes("\0")) throw new TypeError(`Key contains invalid characters: ${JSON.stringify(key)}`);
  return key;
}

function checkEnvValue(value) {
  if (value.includes("\0")) throw new TypeError(`Value contains invalid characters: ${JSON.stringify(value)}`);
  return value;
}

function signalName(signo) {
  if (os.constants.signals[signo] === undefined) throw new TypeError(`Invalid signal: ${signo}`);
  return signo;
}

class PermissionStatus extends EventTarget {
  #state;
  constructor(state, token) {
    if (token !== PERMISSION_TOKEN) throw new TypeError(ILLEGAL_CONSTRUCTOR);
    super();
    this.#state = state;
  }
  get state() {
    return this.#state;
  }
  get partial() {
    return false;
  }
}

class Permissions {
  #states = new Map();
  constructor(token) {
    if (token !== PERMISSION_TOKEN) throw new TypeError(ILLEGAL_CONSTRUCTOR);
  }
  #name(descriptor) {
    const name = descriptor?.name;
    if (!PERMISSION_NAMES.includes(name)) throw new TypeError(`The provided value "${name}" is not a valid permission name`);
    return name;
  }
  #status(name) {
    return new PermissionStatus(this.#states.get(name) ?? PERMISSION_STATE.granted, PERMISSION_TOKEN);
  }
  querySync(descriptor) {
    return this.#status(this.#name(descriptor));
  }
  async query(descriptor) {
    return this.querySync(descriptor);
  }
  requestSync(descriptor) {
    return this.querySync(descriptor);
  }
  async request(descriptor) {
    return this.requestSync(descriptor);
  }
  // permissions.revoke and revokeSync are D7 stubs: the oracle kernel and `deno run` disagree on them.
}

const PERMISSION_TOKEN = Symbol("permissions");

const stdWritable = (stream) => () =>
  new WritableStream({
    write: (chunk) => new Promise((resolve) => stream().write(chunk, () => resolve())),
  });

// DENOC-008, DENOC-018: the runtime's fd 0 carries the host's replies to input requests (prompt, confirm), so
// reading it would steal them and block forever. `deno jupyter` has no stdin for cells either: reads see EOF.
function stdinObject() {
  const object = {
    rid: STD_FD.stdin,
    isTerminal: () => tty.isatty(STD_FD.stdin),
    readSync(buffer) {
      return buffer.length === 0 ? 0 : null;
    },
    async read(buffer) {
      return buffer.length === 0 ? 0 : null;
    },
  };
  let readable;
  Object.defineProperty(object, "readable", {
    enumerable: true,
    get() {
      readable ??= new ReadableStream({
        pull: async (controller) => {
          const chunk = new Uint8Array(READ_CHUNK_BYTES);
          const read = await object.read(chunk);
          if (read === null) controller.close();
          else controller.enqueue(chunk.subarray(0, read));
        },
      });
      return readable;
    },
  });
  return object;
}

function outputObject(name) {
  const stream = () => process[name];
  let writable;
  return {
    rid: STD_FD[name],
    isTerminal: () => tty.isatty(STD_FD[name]),
    write: (bytes) => new Promise((resolve) => stream().write(bytes, () => resolve(bytes.length))),
    writeSync: (bytes) => {
      stream().write(bytes);
      return bytes.length;
    },
    get writable() {
      writable ??= stdWritable(stream)();
      return writable;
    },
  };
}

function buildInfo() {
  const arch = ARCH_NAMES[process.arch] ?? process.arch;
  const platform = BUILD_BY_PLATFORM[process.platform] ?? { os: process.platform, vendor: "unknown", env: undefined, triple: (a) => `${a}-unknown-${process.platform}` };
  return { target: platform.triple(arch), arch, os: platform.os, vendor: platform.vendor, env: platform.env };
}

function createBunCompatShim({ jupyter, command, mainModule }) {
  const Command = command ?? DefaultCommand;
  const noColor = process.env.NO_COLOR !== undefined && process.env.NO_COLOR !== "";
  const permissions = new Permissions(PERMISSION_TOKEN);
  const pathOf = fsPath;

  const shim = {
    version: { deno: DENO_ORACLE_VERSION, v8: process.versions.v8 ?? "0", typescript: TYPESCRIPT_VERSION },
    build: buildInfo(),
    errors: { ...DENO_ERRORS },
    execPath: () => process.execPath,
    cwd: () => process.cwd(),
    chdir: systemSync((dir) => {
      process.chdir(pathOf(dir));
    }),
    exit: (code) => process.exit(code),
    env: {
      get: (key) => process.env[checkEnvKey(String(key))],
      set: (key, value) => {
        process.env[checkEnvKey(String(key))] = checkEnvValue(String(value));
      },
      delete: (key) => {
        delete process.env[checkEnvKey(String(key))];
      },
      has: (key) => Object.hasOwn(process.env, checkEnvKey(String(key))),
      toObject: () => Object.assign(Object.create(null), process.env),
    },
    inspect: (value, options) => util.inspect(value, { depth: INSPECT_DEFAULT_DEPTH, ...options }),
    consoleSize: () => {
      if (!process.stdout.isTTY) throw new Error(NOT_A_TTY_MESSAGE);
      return { columns: process.stdout.columns, rows: process.stdout.rows };
    },
    isatty: (rid) => {
      if (rid !== STD_FD.stdin && rid !== STD_FD.stdout && rid !== STD_FD.stderr) throw new DENO_ERRORS.BadResource(BAD_RESOURCE_MESSAGE);
      return tty.isatty(rid);
    },
    refTimer: () => undefined,
    unrefTimer: () => undefined,
    osRelease: () => os.release(),
    hostname: () => os.hostname(),
    uid: () => process.getuid?.() ?? null,
    gid: () => process.getgid?.() ?? null,
    kill: (pid, signo) => {
      signalName(signo);
      try {
        process.kill(pid, signo);
      } catch (err) {
        throw mapSystemError(err, { keepCode: false });
      }
    },
    addSignalListener: (signo, handler) => {
      process.on(signalName(signo), handler);
    },
    removeSignalListener: (signo, handler) => {
      process.off(signalName(signo), handler);
    },
    SeekMode: { 0: "Start", 1: "Current", 2: "End", ...SEEK_MODE },
    FsFile,
    Permissions,
    PermissionStatus,
    permissions,
    Command,
    ChildProcess,
    connect,

    stdin: stdinObject(),
    stdout: outputObject("stdout"),
    stderr: outputObject("stderr"),

    readTextFile: systemAsync(async (p) => decodeText(await fsp.readFile(pathOf(p)))),
    readTextFileSync: systemSync((p) => decodeText(fs.readFileSync(pathOf(p)))),
    readFile: systemAsync(async (p) => asUint8Array(await fsp.readFile(pathOf(p)))),
    readFileSync: systemSync((p) => asUint8Array(fs.readFileSync(pathOf(p)))),
    writeTextFile: systemAsync((p, data, options) => writeBytes(p, data, options)),
    writeTextFileSync: systemSync((p, data, options) => writeBytesSync(p, data, options)),
    writeFile: systemAsync((p, data, options) => writeBytes(p, data, options)),
    writeFileSync: systemSync((p, data, options) => writeBytesSync(p, data, options)),
    readDir: (p) => {
      const dir = pathOf(p);
      return (async function* () {
        let entries;
        try {
          entries = await fsp.readdir(dir, { withFileTypes: true });
        } catch (err) {
          throw mapSystemError(err);
        }
        for (const entry of entries) yield bunDirEntry(entry);
      })();
    },
    readDirSync: systemSync((p) => fs.readdirSync(pathOf(p), { withFileTypes: true }).map(bunDirEntry)[Symbol.iterator]()),
    stat: systemAsync(async (p) => bunFileInfo(await fsp.stat(pathOf(p)))),
    statSync: systemSync((p) => bunFileInfo(fs.statSync(pathOf(p)), { sync: true })),
    lstat: systemAsync(async (p) => bunFileInfo(await fsp.lstat(pathOf(p)))),
    lstatSync: systemSync((p) => bunFileInfo(fs.lstatSync(pathOf(p)), { sync: true })),
    mkdir: systemAsync(async (p, options) => {
      await fsp.mkdir(pathOf(p), { recursive: options?.recursive ?? false, mode: options?.mode });
    }),
    mkdirSync: systemSync((p, options) => {
      fs.mkdirSync(pathOf(p), { recursive: options?.recursive ?? false, mode: options?.mode });
    }),
    remove: systemAsync(async (p, options) => {
      const target = pathOf(p);
      if ((await fsp.lstat(target)).isDirectory()) {
        if (options?.recursive) await fsp.rm(target, { recursive: true });
        else await fsp.rmdir(target);
      } else await fsp.unlink(target);
    }),
    removeSync: systemSync((p, options) => {
      const target = pathOf(p);
      if (fs.lstatSync(target).isDirectory()) {
        if (options?.recursive) fs.rmSync(target, { recursive: true });
        else fs.rmdirSync(target);
      } else fs.unlinkSync(target);
    }),
    chmod: systemAsync((p, mode) => fsp.chmod(pathOf(p), mode)),
    chmodSync: systemSync((p, mode) => fs.chmodSync(pathOf(p), mode)),
    chown: systemAsync((p, uid, gid) => fsp.chown(pathOf(p), uid ?? -1, gid ?? -1)),
    chownSync: systemSync((p, uid, gid) => fs.chownSync(pathOf(p), uid ?? -1, gid ?? -1)),
    copyFile: systemAsync((from, to) => fsp.copyFile(pathOf(from), pathOf(to))),
    copyFileSync: systemSync((from, to) => fs.copyFileSync(pathOf(from), pathOf(to))),
    rename: systemAsync((from, to) => fsp.rename(pathOf(from), pathOf(to))),
    renameSync: systemSync((from, to) => fs.renameSync(pathOf(from), pathOf(to))),
    realPath: systemAsync((p) => fsp.realpath(pathOf(p))),
    // The native call, like fsp.realpath: the JavaScript one leaves Windows 8.3 names unexpanded (#32).
    realPathSync: systemSync((p) => fs.realpathSync.native(pathOf(p))),
    symlink: systemAsync((target, p) => fsp.symlink(pathOf(target), pathOf(p))),
    symlinkSync: systemSync((target, p) => fs.symlinkSync(pathOf(target), pathOf(p))),
    link: systemAsync((from, to) => fsp.link(pathOf(from), pathOf(to))),
    linkSync: systemSync((from, to) => fs.linkSync(pathOf(from), pathOf(to))),
    readLink: systemAsync((p) => fsp.readlink(pathOf(p))),
    readLinkSync: systemSync((p) => fs.readlinkSync(pathOf(p))),
    utime: systemAsync((p, atime, mtime) => fsp.utimes(pathOf(p), atime, mtime)),
    utimeSync: systemSync((p, atime, mtime) => fs.utimesSync(pathOf(p), atime, mtime)),
    truncate: systemAsync((p, length = 0) => fsp.truncate(pathOf(p), length)),
    truncateSync: systemSync((p, length = 0) => fs.truncateSync(pathOf(p), length)),
    makeTempFile: systemAsync((options) => makeTemp(options, async (name) => (await fsp.open(name, "wx", TEMP_FILE_MODE)).close())),
    makeTempFileSync: systemSync((options) => makeTempSync(options, (name) => fs.closeSync(fs.openSync(name, "wx", TEMP_FILE_MODE)))),
    makeTempDir: systemAsync((options) => makeTemp(options, (name) => fsp.mkdir(name, { mode: TEMP_DIR_MODE }))),
    makeTempDirSync: systemSync((options) => makeTempSync(options, (name) => fs.mkdirSync(name, { mode: TEMP_DIR_MODE }))),
    open: systemAsync(async (p, options) => {
      const fd = await callbackToPromise(fs.open, pathOf(p), openFlags(options), options?.mode ?? DEFAULT_FILE_MODE);
      return new FsFile(fd, { append: Boolean(options?.append) });
    }),
    openSync: systemSync((p, options) => new FsFile(fs.openSync(pathOf(p), openFlags(options), options?.mode ?? DEFAULT_FILE_MODE), { append: Boolean(options?.append) })),
  };
  shim.create = (p) => shim.open(p, { read: true, write: true, create: true, truncate: true });
  shim.createSync = (p) => shim.openSync(p, { read: true, write: true, create: true, truncate: true });

  const getters = {
    pid: () => process.pid,
    ppid: () => process.ppid,
    noColor: () => noColor,
    args: () => [],
    mainModule: () => mainModule ?? pathToFileURL(process.argv[1] ?? path.join(process.cwd(), "index")).href,
    jupyter: () => jupyter,
  };
  for (const [name, get] of Object.entries(getters)) {
    const hidden = name === "jupyter";
    Object.defineProperty(shim, name, { get, enumerable: !hidden, configurable: !hidden });
  }
  Object.defineProperty(shim, "exitCode", {
    get: () => process.exitCode ?? 0,
    set: (code) => {
      process.exitCode = code;
    },
    enumerable: false,
    configurable: false,
  });

  installStubs(shim);
  return shim;
}

/**
 * `target` selects the shim: SHIM_TARGET.node (default) is the Node `--deno-compat` namespace, unchanged;
 * SHIM_TARGET.bunCompat is the Deno 2.1.10 namespace for the Bun compat runtime. `command` replaces the
 * Command class; `mainModule` is `Deno.mainModule` (the cell's `replUrl`).
 */
export function createDenoShim({ jupyter, target = SHIM_TARGET.node, command, mainModule }) {
  if (target === SHIM_TARGET.node) return createNodeShim({ jupyter });
  if (target === SHIM_TARGET.bunCompat) return createBunCompatShim({ jupyter, command, mainModule });
  throw new TypeError(`createDenoShim: unknown target ${JSON.stringify(target)}`);
}
