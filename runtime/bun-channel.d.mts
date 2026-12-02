import type { Handler } from "./evaluator.mjs";

export const STDOUT_FD: 1;
export const STDERR_FD: 2;

export function startChannel(handle: Handler, ready: { [key: string]: unknown }, fd?: number, nonceOf?: () => string | null): (line: string) => void;

/** Writes all of `text` to `fd` before returning, even if the fd is non-blocking. */
export function writeAll(fd: number, text: string | Uint8Array): void;
