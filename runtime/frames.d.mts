export type Frame = { msg: unknown; binary: Buffer | null; dropped?: number };

export const FRAME_MAX_LINE_BYTES: number;

export class FrameReader {
  constructor(expectsBinary?: (msg: any) => number | null, options?: { maxLineBytes?: number });
  push(chunk: Uint8Array): Frame[];
}

export function encodeFrame(obj: unknown, binary?: Uint8Array): Buffer;
