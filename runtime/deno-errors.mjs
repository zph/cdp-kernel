// @ts-self-types="./deno-errors.d.mts"
// `Deno.errors.*` for the Bun compat shim, as Deno 2.1.10 defines them, plus the errno table the shim
// and Deno.Command use to turn Node/Bun system errors into them. (DENOC-008, DENOC-018)

export const DENO_ERROR_NAMES = Object.freeze([
  "NotFound",
  "PermissionDenied",
  "ConnectionRefused",
  "ConnectionReset",
  "ConnectionAborted",
  "NotConnected",
  "AddrInUse",
  "AddrNotAvailable",
  "BrokenPipe",
  "AlreadyExists",
  "InvalidData",
  "TimedOut",
  "Interrupted",
  "WriteZero",
  "WouldBlock",
  "UnexpectedEof",
  "BadResource",
  "Http",
  "Busy",
  "NotSupported",
  "FilesystemLoop",
  "IsADirectory",
  "NetworkUnreachable",
  "NotADirectory",
  "NotCapable",
]);

/** Marks a table entry that maps to the global TypeError instead of a Deno.errors class. */
export const TYPE_ERROR = "TypeError";

/**
 * errno code -> Deno.errors class name. Every row is pinned by test/deno-diff cases against Deno 2.1.10.
 * Deliberately absent (plain `Error` with `code`, as on 2.1.10): EISDIR, ENOTDIR, ENOTEMPTY, ELOOP, EBADF.
 */
export const ERRNO_TO_ERROR_CLASS = Object.freeze({
  ENOENT: "NotFound",
  ESRCH: "NotFound",
  EACCES: "PermissionDenied",
  EPERM: "PermissionDenied",
  EEXIST: "AlreadyExists",
  EINVAL: TYPE_ERROR,
  ECONNREFUSED: "ConnectionRefused",
  ECONNRESET: "ConnectionReset",
  ECONNABORTED: "ConnectionAborted",
  ENOTCONN: "NotConnected",
  EADDRINUSE: "AddrInUse",
  EADDRNOTAVAIL: "AddrNotAvailable",
  EPIPE: "BrokenPipe",
  ETIMEDOUT: "TimedOut",
  EINTR: "Interrupted",
  EAGAIN: "WouldBlock",
  ENETUNREACH: "NetworkUnreachable",
});

export function createDenoErrors() {
  const errors = {};
  for (const name of DENO_ERROR_NAMES) {
    const ErrorClass = class extends Error {};
    Object.defineProperty(ErrorClass, "name", { value: name });
    Object.defineProperty(ErrorClass.prototype, "name", { value: name, writable: true, configurable: true });
    errors[name] = ErrorClass;
  }
  return errors;
}

/** One set of classes shared by every shim and by Deno.Command, so `instanceof` agrees across them. */
export const DENO_ERRORS = createDenoErrors();

/**
 * Rethrow-ready error for a Node/Bun system error: the Deno class for its errno (message and cause kept,
 * `code` kept unless `keepCode` is false), or `err` itself when Deno 2.1.10 leaves it a plain Error.
 */
export function mapSystemError(err, { keepCode = true } = {}) {
  const className = err && ERRNO_TO_ERROR_CLASS[err.code];
  if (!className) return err;
  const Ctor = className === TYPE_ERROR ? TypeError : DENO_ERRORS[className];
  const mapped = new Ctor(err.message, { cause: err });
  if (keepCode) mapped.code = err.code;
  return mapped;
}
