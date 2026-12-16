import { createHash } from "node:crypto";
import { readdir, readFile, readlink } from "node:fs/promises";
import { join } from "node:path";
import type { SourceEntry } from "./github-source.js";

/** Content the review can't see. The run must say so. */
export interface NotReviewed {
  path: string;
  reason: "submodule" | "lfs_pointer";
}

export type SourceCheck =
  | { ok: true; files: number; notReviewed: NotReviewed[] }
  /** Paths, all untrusted text. */
  | { ok: false; missing: string[]; changed: string[]; unexpected: string[] };

/**
 * Compares the unpacked source with GitHub's list for the commit: the same paths, each with
 * GitHub's blob hash. A repository can make GitHub leave files out of the tarball
 * (`export-ignore`) or rewrite them (`export-subst`), which would hide code from the review.
 *
 * Runs where the source is unpacked: inside the sandbox, never in the worker. Symbolic links are
 * never followed.
 *
 * @param root the repository's root: the one directory at the top of GitHub's tarball
 */
export async function checkSource(
  root: string,
  entries: readonly SourceEntry[],
): Promise<SourceCheck> {
  const unpacked = await listFiles(root);
  const notReviewed: NotReviewed[] = [];
  const missing: string[] = [];
  const changed: string[] = [];
  let files = 0;
  for (const { path, kind, sha } of entries) {
    if (kind === "submodule") {
      // Not in the tarball, or only as an empty directory.
      notReviewed.push({ path, reason: "submodule" });
      continue;
    }
    const found = unpacked.get(path);
    unpacked.delete(path);
    if (found === undefined) {
      missing.push(path);
      continue;
    }
    // Only what should be there is opened: reading a FIFO, for example, would never end.
    const content = found === kind ? await original(join(root, path), sha, kind) : null;
    if (content === null) {
      changed.push(path);
      continue;
    }
    files += 1;
    if (kind === "file" && isLfsPointer(content)) notReviewed.push({ path, reason: "lfs_pointer" });
  }
  const unexpected = [...unpacked.keys()];
  return missing.length + changed.length + unexpected.length > 0
    ? { ok: false, missing, changed, unexpected }
    : { ok: true, files, notReviewed };
}

/** Every path that isn't a directory, relative to the root, with "/" between the parts. */
async function listFiles(root: string): Promise<Map<string, "file" | "link" | "other">> {
  const found = new Map<string, "file" | "link" | "other">();
  const directories = [""];
  for (let parent = directories.pop(); parent !== undefined; parent = directories.pop()) {
    for (const entry of await readdir(join(root, parent), { withFileTypes: true })) {
      const path = parent === "" ? entry.name : `${parent}/${entry.name}`;
      if (entry.isDirectory()) directories.push(path);
      else found.set(path, entry.isFile() ? "file" : entry.isSymbolicLink() ? "link" : "other");
    }
  }
  return found;
}

/** Git's name for a file's content. SHA-1, because GitHub's list uses it. */
export function blobHash(content: Buffer): string {
  return createHash("sha1").update(`blob ${content.length}\0`).update(content).digest("hex");
}

/**
 * The content as it is in the commit, or null if it doesn't have GitHub's hash.
 *
 * Git changes honest files too when it builds an archive: `eol=crlf` rewrites line endings, and
 * `ident` fills in `$Id$`. Exactly those two changes are undone. The result must still have
 * GitHub's hash, so nothing can hide behind them.
 */
async function original(path: string, sha: string, kind: "file" | "link"): Promise<Buffer | null> {
  const content = kind === "link" ? await readlink(path, "buffer") : await readFile(path);
  if (blobHash(content) === sha) return content;
  if (kind === "link") return null;
  // latin1 keeps every byte as it is.
  const text = content.toString("latin1");
  const withoutId = text.replaceAll(`$Id: ${sha} $`, "$Id$");
  for (const candidate of [
    withoutId,
    text.replaceAll("\r\n", "\n"),
    withoutId.replaceAll("\r\n", "\n"),
  ]) {
    const undone = Buffer.from(candidate, "latin1");
    if (blobHash(undone) === sha) return undone;
  }
  return null;
}

// As git-lfs reads them (lfs/pointer.go): only the start of the file counts, spaces around it
// don't, two older addresses still work, and "ext-" lines may come first.
const LFS_POINTER_BYTES = 1_024;
const LFS_POINTER =
  /^(?:(?:ext-\S+ .*)?\r?\n)*version (?:https:\/\/git-lfs\.github\.com\/spec\/v1|https:\/\/hawser\.github\.com\/spec\/v1|http:\/\/git-media\.io\/v\/2)\r?\n/;

/** Git LFS stores this small text in the commit, and the real content somewhere else. */
function isLfsPointer(content: Buffer): boolean {
  return LFS_POINTER.test(content.toString("latin1", 0, LFS_POINTER_BYTES).trimStart());
}
