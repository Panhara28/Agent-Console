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
    const content =
      found === "link"
        ? await readlink(join(root, path), "buffer")
        : await readFile(join(root, path));
    if (found !== kind || !matches(content, sha, kind)) {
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
 * Git changes honest files too when it builds an archive: `eol=crlf` rewrites line endings, and
 * `ident` fills in `$Id$`. Exactly those two changes are undone. The result must still have
 * GitHub's hash, so nothing can hide behind them.
 */
function matches(content: Buffer, sha: string, kind: "file" | "link"): boolean {
  if (blobHash(content) === sha) return true;
  if (kind === "link") return false;
  // latin1 keeps every byte as it is.
  const text = content.toString("latin1");
  const withoutId = text.replaceAll(`$Id: ${sha} $`, "$Id$");
  return [withoutId, text.replaceAll("\r\n", "\n"), withoutId.replaceAll("\r\n", "\n")].some(
    (candidate) => blobHash(Buffer.from(candidate, "latin1")) === sha,
  );
}

const LFS_POINTER =
  /^version https:\/\/git-lfs\.github\.com\/spec\/v1\n(?:[a-z0-9.-]+ .+\n)*oid sha256:[0-9a-f]{64}\n/;

/** Git LFS stores this small text in the commit, and the real content somewhere else. */
function isLfsPointer(content: Buffer): boolean {
  return content.length < 1_024 && LFS_POINTER.test(content.toString("latin1"));
}
