import { gzipSync } from "node:zlib";

// Builds tar archives by hand, for tests: real tools refuse to write most of the hostile ones.

export interface TarEntry {
  name: string | Buffer;
  /** "0" file, "5" directory, "2" symbolic link, "1" hard link, and any other flag. */
  type?: string;
  data?: string | Buffer;
  linkName?: string;
  mode?: number;
  /** Written in the header instead of the data's length. */
  size?: number | string;
  prefix?: string;
  magic?: string;
  checksum?: (real: number) => number;
}

export const COMMIT = "c".repeat(40);
export const TOP = "Octo-Org-repo-ccccccc";

function field(block: Buffer, at: number, length: number, value: string | Buffer): void {
  const bytes = typeof value === "string" ? Buffer.from(value) : value;
  bytes.copy(block, at, 0, Math.min(bytes.length, length));
}

const octal = (value: number, length: number) => `${value.toString(8).padStart(length - 1, "0")}\0`;

export function header(entry: TarEntry, dataLength: number): Buffer {
  const block = Buffer.alloc(512);
  field(block, 0, 100, entry.name);
  field(block, 100, 8, octal(entry.mode ?? 0o644, 8));
  field(block, 108, 8, octal(0, 8));
  field(block, 116, 8, octal(0, 8));
  const size = entry.size ?? dataLength;
  field(block, 124, 12, typeof size === "string" ? size : octal(size, 12));
  field(block, 136, 12, octal(0, 12));
  field(block, 156, 1, entry.type ?? "0");
  field(block, 157, 100, entry.linkName ?? "");
  field(block, 257, 8, entry.magic ?? "ustar\u000000");
  field(block, 345, 155, entry.prefix ?? "");
  block.fill(0x20, 148, 156);
  let sum = 0;
  for (const byte of block) sum += byte;
  field(block, 148, 8, `${(entry.checksum?.(sum) ?? sum).toString(8).padStart(6, "0")}\0 `);
  return block;
}

const pad = (length: number) => Buffer.alloc((512 - (length % 512)) % 512);

export function tar(entries: TarEntry[], { end = true }: { end?: boolean } = {}): Buffer {
  const parts: Buffer[] = [];
  for (const entry of entries) {
    const data =
      typeof entry.data === "string" ? Buffer.from(entry.data) : (entry.data ?? Buffer.alloc(0));
    parts.push(header(entry, data.length), data, pad(data.length));
  }
  if (end) parts.push(Buffer.alloc(1024));
  return Buffer.concat(parts);
}

/** A PAX header's records. */
export function pax(records: Record<string, string>): Buffer {
  return Buffer.concat(
    Object.entries(records).map(([key, value]) => {
      const body = ` ${key}=${value}\n`;
      let length = Buffer.byteLength(body) + 1;
      while (String(length).length + Buffer.byteLength(body) !== length) length++;
      return Buffer.from(`${length}${body}`);
    }),
  );
}

/** As `git archive` starts: the commit, then the top-level directory. */
export const START: TarEntry[] = [
  { name: "pax_global_header", type: "g", data: pax({ comment: COMMIT }) },
  { name: `${TOP}/`, type: "5", mode: 0o755 },
];

export const repo = (...entries: TarEntry[]) => gzipSync(tar([...START, ...entries]));
export const file = (
  path: string,
  data: string | Buffer = "x",
  over: Partial<TarEntry> = {},
): TarEntry => ({
  name: `${TOP}/${path}`,
  data,
  ...over,
});
export const dir = (path: string): TarEntry => ({ name: `${TOP}/${path}/`, type: "5" });
export const link = (path: string, target: string, type = "2"): TarEntry => ({
  name: `${TOP}/${path}`,
  type,
  linkName: target,
});
