import type { ChangeFile } from "@agent-console/shared";
import { type GitTree, planTreeChanges, TreePlanError, type TreeReader } from "./tree-plan";

const h = (n: number) => n.toString(16).padStart(40, "0");
const entry = (path: string, mode: string, type: string, n: number) => ({
  path,
  mode,
  type,
  sha: h(n),
});
const trees: Record<string, GitTree> = {
  [h(1)]: {
    sha: h(1),
    truncated: false,
    entries: [
      entry("src", "040000", "tree", 2),
      entry("README.md", "100644", "blob", 10),
      entry("run.sh", "100755", "blob", 11),
      entry("link", "120000", "blob", 12),
      entry("vendor", "160000", "commit", 13),
      entry("big", "040000", "tree", 3),
    ],
  },
  [h(2)]: {
    sha: h(2),
    truncated: false,
    entries: [entry("a.ts", "100644", "blob", 20), entry("Dir", "040000", "tree", 4)],
  },
  [h(3)]: { sha: h(3), truncated: true, entries: [] },
  [h(4)]: { sha: h(4), truncated: false, entries: [] },
};
const read: TreeReader = async (sha) => {
  const tree = trees[sha];
  if (!tree) throw new Error("unknown tree");
  return tree;
};
const file = (path: string, action: ChangeFile["action"], mode = "100644"): ChangeFile =>
  ({
    path,
    action,
    mode,
    ...(action === "delete" ? {} : { content: "x" }),
  }) as ChangeFile;
const problemOf = async (files: ChangeFile[]) => {
  const err = await planTreeChanges(h(1), files, read).then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(TreePlanError);
  return (err as TreePlanError).problem;
};

describe("planTreeChanges", () => {
  it("takes the mode from the reviewed tree, not from the change", async () => {
    const planned = await planTreeChanges(
      h(1),
      [
        file("run.sh", "modify", "100644"),
        file("src/a.ts", "modify", "100755"),
        file("README.md", "delete"),
        file("src/new.ts", "create", "100755"),
        file("fresh/deep/file.ts", "create"),
      ],
      read,
    );
    expect(planned.map((c) => [c.path, c.mode])).toEqual([
      ["run.sh", "100755"],
      ["src/a.ts", "100644"],
      ["README.md", "100644"],
      ["src/new.ts", "100644"],
      ["fresh/deep/file.ts", "100644"],
    ]);
  });

  it.each([
    ["modifying a file that isn't there", [file("nope.ts", "modify")], "missing"],
    ["deleting a file that isn't there", [file("src/nope.ts", "delete")], "missing"],
    ["modifying below a directory that isn't there", [file("x/y.ts", "modify")], "missing"],
    ["creating a file that is there", [file("README.md", "create")], "exists"],
    ["modifying a symbolic link", [file("link", "modify")], "not_a_file"],
    ["deleting a symbolic link", [file("link", "delete")], "not_a_file"],
    ["modifying a submodule", [file("vendor", "modify")], "not_a_file"],
    ["deleting a directory", [file("src", "delete")], "not_a_file"],
    ["writing below a file", [file("README.md/x.ts", "create")], "not_a_file"],
    ["writing below a submodule", [file("vendor/x.ts", "create")], "not_a_file"],
    ["a new file that differs only in case", [file("readme.md", "create")], "collision"],
    ["a new file below a directory of another case", [file("SRC/x.ts", "create")], "collision"],
    ["a case clash one level down", [file("src/dir/x.ts", "create")], "collision"],
    [
      "two new paths that differ only in case",
      [file("fresh/a.ts", "create"), file("Fresh/b.ts", "create")],
      "collision",
    ],
    [
      "two new files that differ only in case",
      [file("src/x.ts", "create"), file("src/X.ts", "create")],
      "collision",
    ],
    ["a directory too big to list", [file("big/x.ts", "create")], "truncated"],
  ] as const)("refuses %s", async (_name, files, problem) => {
    expect(await problemOf([...files])).toBe(problem);
  });
});
