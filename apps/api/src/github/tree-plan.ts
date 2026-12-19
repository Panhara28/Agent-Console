import { type ChangeFile, FILE_MODES } from "@agent-console/shared";

export interface TreeEntry {
  path: string;
  mode: string;
  type: string;
  sha: string;
}
export interface GitTree {
  sha: string;
  truncated: boolean;
  entries: TreeEntry[];
}
/** One level of a tree, not the whole of it: a big repository's full tree doesn't fit one answer. */
export type TreeReader = (sha: string) => Promise<GitTree>;

export type TreeProblem =
  /** A directory was too large for GitHub to list in one answer. */
  | "truncated"
  /** A modify or a delete of a path that isn't in the reviewed commit. */
  | "missing"
  /** A create of a path that is. */
  | "exists"
  /** A symbolic link, a submodule or a directory where a file is needed, or a file where a directory is. */
  | "not_a_file"
  /** Another path differs only in case or Unicode form. */
  | "collision";

export class TreePlanError extends Error {
  constructor(
    readonly problem: TreeProblem,
    readonly path: string,
  ) {
    super(`The change doesn't fit the reviewed commit: ${problem}`);
    this.name = "TreePlanError";
  }
}

export interface PlannedChange {
  path: string;
  action: ChangeFile["action"];
  /** From the reviewed tree, or 100644 for a new file. Never what the worker said. */
  mode: (typeof FILE_MODES)[number];
  content?: string;
}

const fold = (name: string) => name.normalize("NFC").toLowerCase();
const isFileMode = (mode: string): mode is (typeof FILE_MODES)[number] =>
  (FILE_MODES as readonly string[]).includes(mode);

/**
 * Checks every file against the reviewed commit's tree, one directory at a time, and fixes each
 * file's mode from that tree. A symbolic link or submodule can't be modified or deleted (a `sha`
 * of null on a path that is a directory would delete the whole directory), a new file can't
 * collide by case with an existing one, and nothing is guessed.
 */
export async function planTreeChanges(
  rootTree: string,
  files: readonly ChangeFile[],
  read: TreeReader,
): Promise<PlannedChange[]> {
  const planned: PlannedChange[] = [];
  // Names this change set adds, by directory: two of them may not differ only in case.
  const added = new Map<string, string>();
  for (const file of files) {
    const parts = file.path.split("/");
    for (let i = 0; i < parts.length; i++) {
      const parent = fold(parts.slice(0, i).join("/"));
      const key = `${parent}/${fold(parts[i] as string)}`;
      const spelled = parts.slice(0, i + 1).join("/");
      const earlier = added.get(key);
      if (earlier !== undefined && earlier !== spelled)
        throw new TreePlanError("collision", file.path);
      added.set(key, spelled);
    }
    const names = file.path.split("/");
    const leaf = names.pop() as string;
    // Null once a directory doesn't exist: nothing below it does.
    let dir: string | null = rootTree;
    for (const name of names) {
      if (dir === null) break;
      const found: TreeEntry | undefined = await lookup(read, dir, name, file.path);
      if (found === undefined) {
        // A new directory is fine for a create, if no sibling collides.
        if (file.action !== "create") throw new TreePlanError("missing", file.path);
        dir = null;
      } else if (found.type !== "tree") {
        throw new TreePlanError("not_a_file", file.path);
      } else {
        dir = found.sha;
      }
    }
    const entry = dir === null ? undefined : await lookup(read, dir, leaf, file.path);
    if (file.action === "create") {
      if (entry !== undefined) throw new TreePlanError("exists", file.path);
      planned.push({ path: file.path, action: "create", mode: "100644", content: file.content });
      continue;
    }
    if (entry === undefined) throw new TreePlanError("missing", file.path);
    if (entry.type !== "blob" || !isFileMode(entry.mode)) {
      throw new TreePlanError("not_a_file", file.path);
    }
    planned.push({ path: file.path, action: file.action, mode: entry.mode, content: file.content });
  }
  return planned;
}

/** The entry of that exact name; throws if a different spelling of it exists. */
async function lookup(
  read: TreeReader,
  treeSha: string,
  name: string,
  path: string,
): Promise<TreeEntry | undefined> {
  const tree = await read(treeSha);
  if (tree.truncated) throw new TreePlanError("truncated", path);
  const exact = tree.entries.find((entry) => entry.path === name);
  const clash = tree.entries.some(
    (entry) => entry.path !== name && fold(entry.path) === fold(name),
  );
  if (clash) throw new TreePlanError("collision", path);
  return exact;
}
