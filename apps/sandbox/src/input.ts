import { Readable } from "node:stream";
import { type SandboxInput, SandboxInputSchema } from "@agent-console/shared";

// What the sandbox reads on stdin: the length of GitHub's file list (4 bytes, big-endian), the
// list as JSON, then the gzipped tarball until the end. The worker writes it; nothing of it is
// trusted.

export interface InputLimits {
  listBytes: number;
  tarballBytes: number;
}

export const INPUT_LIMITS: InputLimits = {
  // GitHub's list is at most 7 MB; JSON escapes can make it larger.
  listBytes: 32 * 1024 * 1024,
  tarballBytes: 100 * 1024 * 1024,
};

/** Our own words, safe to show. */
export class InputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InputError";
  }
}

/** Writes the input as the sandbox reads it. For the worker (and tests). */
export function encodeInput(input: SandboxInput, tarball: Uint8Array): Buffer {
  const list = Buffer.from(JSON.stringify(input));
  const length = Buffer.alloc(4);
  length.writeUInt32BE(list.length);
  return Buffer.concat([length, list, tarball]);
}

export async function readInput(
  stream: AsyncIterable<Buffer>,
  limits: InputLimits = INPUT_LIMITS,
): Promise<{ input: SandboxInput; tarball: Readable }> {
  const chunks = stream[Symbol.asyncIterator]();
  let pending: Buffer = Buffer.alloc(0);
  // Joined once there are enough bytes, not on every chunk.
  const fill = async (size: number) => {
    const parts: Buffer[] = [pending];
    let length = pending.length;
    while (length < size) {
      const next = await chunks.next();
      if (next.done) throw new InputError("The input ended early");
      parts.push(next.value);
      length += next.value.length;
    }
    pending = Buffer.concat(parts);
  };
  await fill(4);
  const length = pending.readUInt32BE(0);
  if (length > limits.listBytes) throw new InputError("The file list is too large");
  await fill(4 + length);
  let input: SandboxInput;
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(pending.subarray(4, 4 + length));
    input = SandboxInputSchema.parse(JSON.parse(text));
  } catch {
    throw new InputError("The file list is not valid");
  }
  const first = pending.subarray(4 + length);
  async function* rest(): AsyncGenerator<Buffer> {
    let total = first.length;
    if (total > limits.tarballBytes) throw new InputError("The tarball is too large");
    if (first.length > 0) yield first;
    for (let next = await chunks.next(); !next.done; next = await chunks.next()) {
      total += next.value.length;
      if (total > limits.tarballBytes) throw new InputError("The tarball is too large");
      yield next.value;
    }
  }
  return { input, tarball: Readable.from(rest(), { objectMode: false }) };
}
