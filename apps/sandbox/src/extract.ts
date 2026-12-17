import { constants } from "node:fs";
import { mkdir, open, readdir, symlink } from "node:fs/promises";
import { join } from "node:path";
import type { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createGunzip } from "node:zlib";

// Unpacks GitHub's tarball of a commit: the output of `git archive`, gzipped. The archive comes
// from the reviewed repository, so it is hostile. Only what `git archive` writes is understood,
// and everything else is refused: an entry is never skipped, because a skipped file would be
// missing from the review without anyone noticing.

export interface ExtractLimits {
  /** File content, counted on the bytes written, not on the sizes the headers claim. */
  unpackedBytes: number;
  fileBytes: number;
  /** Files and links. */
  files: number;
  directories: number;
  /** Of a path inside the repository. */
  pathBytes: number;
  /** All bytes out of gzip, headers and padding included: the bound for a zip bomb. */
  decompressedBytes: number;
  /** Of one extended header. */
  paxBytes: number;
}

export const EXTRACT_LIMITS: ExtractLimits = {
  unpackedBytes: 500 * 1024 * 1024,
  fileBytes: 50 * 1024 * 1024,
  files: 50_000,
  directories: 50_000,
  pathBytes: 1_024,
  decompressedBytes: 600 * 1024 * 1024,
  paxBytes: 64 * 1024,
};

/** Why an archive was refused. Our own words: never a path or other text from the archive. */
export class ArchiveError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ArchiveError";
  }
}

export interface Extracted {
  /** The commit, from the archive's global header. */
  commitSha: string;
  files: number;
  links: number;
  directories: number;
}

const BLOCK = 512;
/** Linux limits one part of a path to 255 bytes. */
const NAME_BYTES = 255;
/** As Linux: more links in one path is treated as a loop. */
const MAX_LINK_HOPS = 40;
/** Path parts followed while checking all the links of one archive. Honest repositories use few. */
const MAX_LINK_STEPS = 1_000_000;
/** Owner may read and write; group and others read. The executable bit is kept, nothing else. */
const FILE_MODE = 0o644;
const DIRECTORY_MODE = 0o755;

type Kind = "file" | "directory" | "link";
const TYPES: Record<string, Kind> = { "0": "file", "\0": "file", "5": "directory", "2": "link" };

/**
 * Unpacks a gzipped `git archive` into `target`, which must be an empty directory. The archive's
 * one top-level directory is removed, so `target` becomes the repository's root.
 *
 * Throws ArchiveError for anything it refuses. Whatever was written stays inside `target`.
 */
export async function extractSource(
  gzipped: Readable,
  target: string,
  limits: ExtractLimits = EXTRACT_LIMITS,
): Promise<Extracted> {
  if ((await readdir(target)).length > 0) throw new Error("The target directory is not empty");
  const gunzip = createGunzip();
  const piped = pipeline(gzipped, gunzip);
  // Read below, so this only marks a failure as handled until then.
  piped.catch(() => undefined);
  try {
    const result = await new Extractor(new BlockReader(gunzip, limits), target, limits).run();
    await piped;
    return result;
  } catch (err) {
    gunzip.destroy();
    gzipped.destroy();
    if (err instanceof ArchiveError) throw err;
    // zlib's errors say that the data is broken, nothing else.
    if (isZlibError(err)) throw new ArchiveError("The archive is not valid gzip data");
    throw err;
  }
}

/** Not `instanceof Error`: zlib's errors can come from another realm (as in Jest). */
function isZlibError(err: unknown): boolean {
  return typeof err === "object" && err !== null && "code" in err && /^Z_/.test(String(err.code));
}

/** Exactly the bytes asked for, from the decompressed stream. */
class BlockReader {
  private readonly chunks: AsyncIterator<Buffer>;
  private pending: Buffer = Buffer.alloc(0);
  private total = 0;

  constructor(
    source: AsyncIterable<Buffer>,
    private readonly limits: ExtractLimits,
  ) {
    this.chunks = source[Symbol.asyncIterator]();
  }

  /** Null at the end of the data, if nothing of the block was there. */
  async take(size: number): Promise<Buffer | null> {
    while (this.pending.length < size) {
      if (!(await this.fill())) {
        if (this.pending.length === 0) return null;
        throw truncated();
      }
    }
    const taken = this.pending.subarray(0, size);
    this.pending = this.pending.subarray(size);
    return taken;
  }

  /** At most `size` bytes, as they come: for file content, which can be large. */
  async piece(size: number): Promise<Buffer> {
    if (this.pending.length === 0 && !(await this.fill())) throw truncated();
    const taken = this.pending.subarray(0, Math.min(size, this.pending.length));
    this.pending = this.pending.subarray(taken.length);
    return taken;
  }

  /** What follows the end of the archive may only be zeros: `git archive` pads with them. */
  async expectOnlyZeros(): Promise<void> {
    do {
      if (this.pending.some((byte) => byte !== 0)) {
        throw new ArchiveError("The archive is followed by other data");
      }
      this.pending = Buffer.alloc(0);
    } while (await this.fill());
  }

  private async fill(): Promise<boolean> {
    const next = await this.chunks.next();
    if (next.done) return false;
    this.total += next.value.length;
    if (this.total > this.limits.decompressedBytes) {
      throw new ArchiveError("The archive unpacks to more than the limit");
    }
    this.pending =
      this.pending.length === 0 ? next.value : Buffer.concat([this.pending, next.value]);
    return true;
  }
}

const truncated = () => new ArchiveError("The archive is truncated");

interface Header {
  kind: Kind;
  type: string;
  size: number;
  mode: number;
  name: string;
  linkName: string;
}

class Extractor {
  /** Every path written, relative to the root: what it is. */
  private readonly written = new Map<string, Kind>();
  private readonly links = new Map<string, string>();
  private top: string | undefined;
  private commitSha: string | undefined;
  private extended: Map<string, string> | undefined;
  private first = true;
  private unpacked = 0;
  private files = 0;
  private directories = 0;

  constructor(
    private readonly reader: BlockReader,
    private readonly target: string,
    private readonly limits: ExtractLimits,
  ) {}

  async run(): Promise<Extracted> {
    for (;;) {
      const block = await this.reader.take(BLOCK);
      if (block === null) throw truncated();
      if (isZero(block)) {
        const second = await this.reader.take(BLOCK);
        if (second === null || !isZero(second))
          throw new ArchiveError("The archive's end is broken");
        await this.reader.expectOnlyZeros();
        break;
      }
      const header = parseHeader(block);
      const first = this.first;
      this.first = false;
      if (header.type === "g") {
        if (!first) throw new ArchiveError("A global header is not at the start");
        const records = await this.readExtended(header, new Set(["comment"]));
        const comment = records.get("comment");
        if (comment === undefined || !/^[0-9a-f]{40}$/.test(comment)) {
          throw new ArchiveError("The global header has no commit");
        }
        this.commitSha = comment;
        continue;
      }
      if (header.type === "x") {
        if (this.extended) throw new ArchiveError("Two extended headers in a row");
        this.extended = await this.readExtended(header, new Set(["path", "linkpath"]));
        continue;
      }
      await this.entry(header);
    }
    if (this.extended) throw new ArchiveError("An extended header has no entry");
    if (this.top === undefined || this.commitSha === undefined) {
      throw new ArchiveError("The archive is not a commit's tarball");
    }
    this.checkLinks();
    return {
      commitSha: this.commitSha,
      files: this.files - this.links.size,
      links: this.links.size,
      directories: this.directories,
    };
  }

  private async entry(header: Header): Promise<void> {
    const extended = this.extended;
    this.extended = undefined;
    if (extended?.has("linkpath") && header.kind !== "link") {
      throw new ArchiveError("A link target on an entry that isn't a link");
    }
    const path = this.relativePath(extended?.get("path") ?? header.name, header.kind);
    if (path === null) return;
    const linkTarget = extended?.get("linkpath") ?? header.linkName;

    if (this.written.has(path)) throw new ArchiveError("The archive has the same path twice");
    const slash = path.lastIndexOf("/");
    // `git archive` writes every directory before what it holds. So the parent is a directory
    // that was just written, never a link: nothing can be written through a link.
    if (slash !== -1 && this.written.get(path.slice(0, slash)) !== "directory") {
      throw new ArchiveError("An entry's directory is missing or isn't a directory");
    }
    const absolute = join(this.target, path);

    if (header.kind === "directory") {
      if (header.size !== 0) throw new ArchiveError("A directory has content");
      if (++this.directories > this.limits.directories) {
        throw new ArchiveError("The archive has too many directories");
      }
      await mkdir(absolute, { mode: DIRECTORY_MODE });
    } else {
      if (++this.files > this.limits.files)
        throw new ArchiveError("The archive has too many files");
      if (header.kind === "link") {
        if (header.size !== 0) throw new ArchiveError("A link has content");
        this.checkLinkTarget(linkTarget);
        this.links.set(path, linkTarget);
        await symlink(linkTarget, absolute);
      } else {
        await this.writeFile(absolute, header);
      }
    }
    this.written.set(path, header.kind);
  }

  /** The path below the top-level directory. Null for that directory itself. */
  private relativePath(raw: string, kind: Kind): string | null {
    // `git archive` ends a directory's name with "/".
    const name = kind === "directory" && raw.endsWith("/") ? raw.slice(0, -1) : raw;
    const parts = name.split("/");
    for (const part of parts) {
      if (part === "" || part === "." || part === ".." || part.includes("\0")) {
        // Absolute paths start with an empty part.
        throw new ArchiveError("A path is absolute or has an empty, '.' or '..' part");
      }
      if (Buffer.byteLength(part) > NAME_BYTES) throw new ArchiveError("A name is too long");
    }
    if (this.top === undefined) {
      if (kind !== "directory" || parts.length !== 1) {
        throw new ArchiveError("The archive doesn't start with one top-level directory");
      }
      this.top = name;
      return null;
    }
    if (parts[0] !== this.top || parts.length === 1) {
      throw new ArchiveError("An entry is outside the top-level directory");
    }
    const path = parts.slice(1).join("/");
    if (Buffer.byteLength(path) > this.limits.pathBytes)
      throw new ArchiveError("A path is too long");
    return path;
  }

  private checkLinkTarget(target: string): void {
    if (target === "" || target.startsWith("/") || target.includes("\0")) {
      throw new ArchiveError("A link's target is empty or absolute");
    }
    if (Buffer.byteLength(target) > this.limits.pathBytes) {
      throw new ArchiveError("A link's target is too long");
    }
  }

  private async writeFile(absolute: string, header: Header): Promise<void> {
    if (header.size > this.limits.fileBytes)
      throw new ArchiveError("A file is over the size limit");
    if (this.unpacked + header.size > this.limits.unpackedBytes) {
      throw new ArchiveError("The archive unpacks to more than the limit");
    }
    const executable = (header.mode & 0o100) !== 0;
    // Never through a link, never over something that is there.
    const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW;
    const file = await open(absolute, flags, executable ? FILE_MODE | 0o111 : FILE_MODE);
    try {
      let left = header.size;
      while (left > 0) {
        const piece = await this.reader.piece(left);
        await file.write(piece);
        left -= piece.length;
        this.unpacked += piece.length;
      }
    } finally {
      await file.close();
    }
    await this.skipPadding(header.size);
  }

  /** Records of a PAX header (POSIX.1-2001): "<length> <key>=<value>\n". */
  private async readExtended(header: Header, allowed: ReadonlySet<string>) {
    if (header.size > this.limits.paxBytes)
      throw new ArchiveError("An extended header is too large");
    const data = (await this.reader.take(header.size)) ?? Buffer.alloc(0);
    if (data.length !== header.size) throw truncated();
    await this.skipPadding(header.size);
    const records = new Map<string, string>();
    let at = 0;
    while (at < data.length) {
      const space = data.indexOf(0x20, at);
      const digits = space === -1 ? "" : data.toString("latin1", at, space);
      const length = /^[1-9][0-9]{0,6}$/.test(digits) ? Number(digits) : NaN;
      if (!(length > digits.length + 1) || at + length > data.length) {
        throw new ArchiveError("An extended header is broken");
      }
      const end = at + length - 1;
      if (data[end] !== 0x0a) throw new ArchiveError("An extended header is broken");
      const record = utf8(data.subarray(space + 1, end));
      const equals = record.indexOf("=");
      const key = record.slice(0, equals);
      if (equals < 1 || !allowed.has(key)) {
        throw new ArchiveError("An extended header has a key that isn't understood");
      }
      if (records.has(key)) throw new ArchiveError("An extended header has a key twice");
      records.set(key, record.slice(equals + 1));
      at += length;
    }
    return records;
  }

  private async skipPadding(size: number): Promise<void> {
    const padding = (BLOCK - (size % BLOCK)) % BLOCK;
    if (padding > 0 && (await this.reader.take(padding)) === null) throw truncated();
  }

  /**
   * Follows every link as the kernel would, through the other links. Nothing but the archive's
   * entries is in the root, so this finds every link that leads outside it.
   */
  private checkLinks(): void {
    let steps = 0;
    for (const [path, target] of this.links) {
      // prefixes[i] is the resolved path up to part i, or null once it is longer than any entry
      // can be: no link can be there. Each step is then a short concatenation, never a join.
      const prefixes: (string | null)[] = [];
      const push = (part: string) => {
        const previous = prefixes.at(-1);
        prefixes.push(
          previous === undefined
            ? part
            : previous === null || previous.length + 1 + part.length > this.limits.pathBytes
              ? null
              : `${previous}/${part}`,
        );
      };
      for (const part of path.split("/").slice(0, -1)) push(part);
      const stack = target.split("/").reverse();
      let hops = 0;
      for (let part = stack.pop(); part !== undefined; part = stack.pop()) {
        // For the whole archive: many links that point through each other could otherwise keep
        // the sandbox busy for most of the job's time (found in the security review).
        if (++steps > MAX_LINK_STEPS) throw new ArchiveError("The links take too long to check");
        if (part === "" || part === ".") continue;
        if (part === "..") {
          if (prefixes.length === 0) throw new ArchiveError("A link points outside the repository");
          prefixes.pop();
          continue;
        }
        push(part);
        const key = prefixes.at(-1);
        const next = key === null || key === undefined ? undefined : this.links.get(key);
        if (next === undefined) continue;
        if (++hops > MAX_LINK_HOPS) throw new ArchiveError("Links form a loop");
        prefixes.pop();
        const parts = next.split("/");
        for (let i = parts.length - 1; i >= 0; i--) stack.push(parts[i] ?? "");
      }
    }
  }
}

function isZero(block: Buffer): boolean {
  return block.every((byte) => byte === 0);
}

/** A ustar header as `git archive` writes it. */
function parseHeader(block: Buffer): Header {
  let sum = 0;
  for (let i = 0; i < BLOCK; i++) sum += i >= 148 && i < 156 ? 0x20 : (block[i] ?? 0);
  if (octal(block, 148, 8) !== sum) throw new ArchiveError("A header's checksum is wrong");
  if (block.toString("latin1", 257, 265) !== "ustar\u000000") {
    throw new ArchiveError("A header isn't in the ustar format");
  }
  const type = String.fromCharCode(block[156] ?? 0);
  const size = octal(block, 124, 12);
  const kind = TYPES[type];
  if (kind === undefined && type !== "g" && type !== "x") {
    // Hard links, devices, FIFOs, sparse files, GNU long names and the rest.
    throw new ArchiveError("An entry's type isn't supported");
  }
  const prefix = text(block, 345, 155);
  const name = text(block, 0, 100);
  return {
    kind: kind ?? "file",
    type,
    size,
    mode: octal(block, 100, 8),
    name: prefix === "" ? name : `${prefix}/${name}`,
    linkName: text(block, 157, 100),
  };
}

/** Digits 0-7, then only NUL or spaces. No base-256 numbers, no signs. */
function octal(block: Buffer, start: number, length: number): number {
  const field = block.toString("latin1", start, start + length);
  const match = /^ *([0-7]{1,12})[ \0]*$/.exec(field);
  if (!match?.[1]) throw new ArchiveError("A header has a broken number");
  return parseInt(match[1], 8);
}

function text(block: Buffer, start: number, length: number): string {
  const field = block.subarray(start, start + length);
  const end = field.indexOf(0);
  return utf8(end === -1 ? field : field.subarray(0, end));
}

function utf8(bytes: Uint8Array): string {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new ArchiveError("A name isn't valid UTF-8");
  }
}
