import { constants } from "node:fs";
import { createHash } from "node:crypto";
import { lstat, open, realpath } from "node:fs/promises";
import { join, sep } from "node:path";
import {
  type ChangeFile,
  ChangeSetSchema,
  foldPath,
  type ChangeSet,
  MAX_CHANGE_FILE_BYTES,
  type ImplementResult,
  type SourceEntry,
} from "@agent-console/shared";

// Turns the edits of an implement_fix answer into a change set. The agent never writes a file:
// this code reads the checked source (never following a symbolic link), applies the edits in
// memory and hands back whole files. The paths already passed `changePathProblem`; what is checked
// here is the tree: does the path exist, is it a plain file, and does a new path collide with one
// that GitHub would keep apart and a checkout wouldn't.

/** Our own words, safe to show. */
export class EditError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EditError";
  }
}

/** The key under which two paths are the same file on a case-insensitive, normalising disk. */
const fold = foldPath;
const utf8Bytes = (text: string) => Buffer.byteLength(text, "utf8");

interface Tree {
  /** Every path of GitHub's list, folded. */
  keys: Set<string>;
  /** Every directory on the way to one of them, folded. */
  directories: Set<string>;
  /** Exact path to its entry. */
  entries: Map<string, SourceEntry>;
}

function indexTree(entries: readonly SourceEntry[]): Tree {
  const tree: Tree = { keys: new Set(), directories: new Set(), entries: new Map() };
  for (const entry of entries) {
    const { path } = entry;
    tree.entries.set(path, entry);
    tree.keys.add(fold(path));
    const parts = path.split("/");
    for (let i = 1; i < parts.length; i += 1)
      tree.directories.add(fold(parts.slice(0, i).join("/")));
  }
  return tree;
}

interface Original {
  text: string;
  mode: ChangeFile["mode"];
}

/**
 * A plain file of the checked source, read without following a link. No parent may be a link, and
 * the real path of the parent stays inside the root.
 */
async function readOriginal(root: string, path: string, sha: string, n: number): Promise<Original> {
  const unreadable = new EditError(`Edit ${n}: the file can't be read as text`);
  const parts = path.split("/");
  try {
    const realRoot = await realpath(root);
    let current = root;
    for (const part of parts.slice(0, -1)) {
      current = join(current, part);
      if (!(await lstat(current)).isDirectory()) throw unreadable;
    }
    const parent = await realpath(current);
    if (parent !== realRoot && !parent.startsWith(realRoot + sep)) throw unreadable;
    const file = await open(
      join(root, path),
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    try {
      const stat = await file.stat();
      if (!stat.isFile()) throw unreadable;
      if (stat.size > MAX_CHANGE_FILE_BYTES) {
        throw new EditError(`Edit ${n}: the file is too large to change`);
      }
      const bytes = await file.readFile();
      // The unpacked file may be GitHub's export of the blob (line endings, `$Id$`), which the
      // check accepts: an edit must start from the commit's own bytes, or it would rewrite them.
      const blob = createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
      if (blob !== sha) {
        throw new EditError(`Edit ${n}: the file isn't the commit's own text (an export setting)`);
      }
      const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      if (text.includes("\u0000")) throw unreadable;
      return { text, mode: (stat.mode & 0o111) === 0 ? "100644" : "100755" };
    } finally {
      await file.close();
    }
  } catch (err) {
    throw err instanceof EditError ? err : unreadable;
  }
}

interface State {
  action: ChangeFile["action"];
  mode: ChangeFile["mode"];
  original?: string;
  content?: string;
}

export async function applyEdits(
  root: string,
  entries: readonly SourceEntry[],
  result: ImplementResult,
): Promise<ChangeSet> {
  const tree = indexTree(entries);
  const states = new Map<string, State>();
  // What new files take: their own folded paths and directories, against each other.
  const createdKeys = new Set<string>();
  const createdDirectories = new Set<string>();
  const touched = (path: string) => states.get(path);

  for (const [index, edit] of result.edits.entries()) {
    const n = index + 1;
    const { path } = edit;
    if (edit.kind === "create") {
      const key = fold(path);
      const parts = path.split("/");
      const ancestors = parts.slice(0, -1).map((_, i) => fold(parts.slice(0, i + 1).join("/")));
      if (
        states.has(path) ||
        tree.keys.has(key) ||
        tree.directories.has(key) ||
        createdKeys.has(key) ||
        createdDirectories.has(key) ||
        ancestors.some((a) => tree.keys.has(a) || createdKeys.has(a))
      ) {
        throw new EditError(`Edit ${n}: the new path collides with one that exists`);
      }
      createdKeys.add(key);
      for (const ancestor of ancestors) createdDirectories.add(ancestor);
      states.set(path, { action: "create", mode: "100644", content: edit.content });
      continue;
    }

    let state = touched(path);
    if (state === undefined) {
      const entry = tree.entries.get(path);
      if (entry?.kind !== "file") {
        throw new EditError(`Edit ${n}: the path isn't a file of the reviewed commit`);
      }
      const original = await readOriginal(root, path, entry.sha, n);
      state = {
        action: edit.kind === "delete" ? "delete" : "modify",
        mode: original.mode,
        original: original.text,
        ...(edit.kind === "delete" ? {} : { content: original.text }),
      };
      states.set(path, state);
      if (edit.kind === "delete") continue;
    } else if (edit.kind === "delete") {
      throw new EditError(`Edit ${n}: the file was already changed`);
    }
    if (state.action === "delete" || state.content === undefined) {
      throw new EditError(`Edit ${n}: the file was deleted`);
    }
    // Only a replace is left here.
    if (edit.kind !== "replace") throw new EditError(`Edit ${n}: the file was already changed`);
    const at = state.content.indexOf(edit.oldText);
    if (at < 0) throw new EditError(`Edit ${n}: the text to replace isn't in the file`);
    if (state.content.indexOf(edit.oldText, at + 1) >= 0) {
      throw new EditError(`Edit ${n}: the text to replace is in the file more than once`);
    }
    const next =
      state.content.slice(0, at) + edit.newText + state.content.slice(at + edit.oldText.length);
    if (utf8Bytes(next) > MAX_CHANGE_FILE_BYTES) {
      throw new EditError(`Edit ${n}: the file would be too large`);
    }
    state.content = next;
  }

  const files: ChangeFile[] = [];
  for (const [path, state] of states) {
    // An edit and its undoing leave the file as it was: not part of the change.
    if (state.action === "modify" && state.content === state.original) continue;
    files.push({
      path,
      action: state.action,
      mode: state.mode,
      ...(state.action === "delete" ? {} : { content: state.content ?? "" }),
    });
  }
  if (files.length === 0) throw new EditError("The edits change nothing");
  const set = ChangeSetSchema.safeParse({ summary: result.summary, files });
  if (!set.success) throw new EditError("The change doesn't fit the limits of a change set");
  return set.data;
}
