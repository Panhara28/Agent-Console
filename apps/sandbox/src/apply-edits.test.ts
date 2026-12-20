import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, symlink, writeFile, chmod } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ImplementResult, SourceEntry } from "@agent-console/shared";
import { applyEdits, EditError } from "./apply-edits.js";

const SHA = "a".repeat(40);
const blobSha = (content: string | Buffer) => {
  const bytes = Buffer.from(content);
  return createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
};

describe("applyEdits", () => {
  let root: string;
  let outside: string;
  const entries: SourceEntry[] = [];

  async function put(path: string, text: string, mode = 0o644): Promise<void> {
    await mkdir(join(root, path, ".."), { recursive: true });
    await writeFile(join(root, path), text);
    await chmod(join(root, path), mode);
    entries.push({ path, kind: "file", sha: blobSha(text) });
  }

  beforeEach(async () => {
    entries.length = 0;
    root = await mkdtemp(join(tmpdir(), "apply-"));
    outside = await mkdtemp(join(tmpdir(), "outside-"));
    await put("src/a.ts", "one\ntwo\nthree\n");
    await put("src/b.ts", "keep\n");
    await put("bin/run.sh", "echo\n", 0o755);
    await put("Dir/Present.txt", "x\n");
    await put("caf\u00e9.ts", "x\n");
    await put("assets.txt", "x\n");
    await writeFile(join(outside, "secret.txt"), "secret");
    await symlink(join(outside, "secret.txt"), join(root, "link.txt"));
    entries.push({ path: "link.txt", kind: "link", sha: SHA });
    await symlink(outside, join(root, "linkdir"));
    entries.push({ path: "linkdir/secret.txt", kind: "file", sha: SHA });
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  });

  const run = (edits: ImplementResult["edits"]) =>
    applyEdits(root, entries, { summary: "s", edits });
  const refused = (edits: ImplementResult["edits"], text: RegExp) =>
    expect(run(edits)).rejects.toThrow(text);

  it("replaces, creates and deletes, and gives whole files", async () => {
    const set = await run([
      { kind: "replace", path: "src/a.ts", oldText: "two", newText: "2" },
      { kind: "create", path: "src/new.ts", content: "new\n" },
      { kind: "delete", path: "src/b.ts" },
    ]);
    expect(set.summary).toBe("s");
    expect(set.files).toEqual([
      { path: "src/a.ts", action: "modify", mode: "100644", content: "one\n2\nthree\n" },
      { path: "src/new.ts", action: "create", mode: "100644", content: "new\n" },
      { path: "src/b.ts", action: "delete", mode: "100644" },
    ]);
  });

  it("applies the edits of one file in order, each to the result of the one before", async () => {
    const set = await run([
      { kind: "replace", path: "src/a.ts", oldText: "one", newText: "uno" },
      { kind: "replace", path: "src/a.ts", oldText: "uno\ntwo", newText: "UNO TWO" },
    ]);
    expect(set.files[0]?.content).toBe("UNO TWO\nthree\n");
  });

  it("refuses a file that isn't the commit's own bytes (an export setting rewrote it)", async () => {
    await put("crlf.txt", "a\r\nb\r\n");
    entries.pop();
    entries.push({ path: "crlf.txt", kind: "file", sha: blobSha("a\nb\n") });
    await refused([{ kind: "replace", path: "crlf.txt", oldText: "a", newText: "c" }], /own text/);
    await refused([{ kind: "delete", path: "crlf.txt" }], /own text/);
  });

  it("keeps the executable bit of a file it changes", async () => {
    const set = await run([
      { kind: "replace", path: "bin/run.sh", oldText: "echo", newText: "echo hi" },
    ]);
    expect(set.files[0]?.mode).toBe("100755");
  });

  it("drops a file that an edit and its undoing left as it was", async () => {
    const set = await run([
      { kind: "replace", path: "src/a.ts", oldText: "one", newText: "uno" },
      { kind: "replace", path: "src/a.ts", oldText: "uno", newText: "one" },
      { kind: "create", path: "src/x.ts", content: "x" },
    ]);
    expect(set.files.map((file) => file.path)).toEqual(["src/x.ts"]);
    await refused(
      [
        { kind: "replace", path: "src/a.ts", oldText: "one", newText: "uno" },
        { kind: "replace", path: "src/a.ts", oldText: "uno", newText: "one" },
      ],
      /change nothing/,
    );
  });

  it.each([
    ["text that isn't there", "zzz", /isn't in the file/],
    ["text that is there twice", "e", /more than once/],
  ])("refuses a replace of %s", async (_, oldText, text) => {
    await refused([{ kind: "replace", path: "src/a.ts", oldText, newText: "f" }], text);
  });

  it("refuses a replace of a file that isn't in the list, or that differs in case", async () => {
    await refused(
      [{ kind: "replace", path: "src/c.ts", oldText: "a", newText: "b" }],
      /isn't a file/,
    );
    await refused(
      [{ kind: "replace", path: "SRC/a.ts", oldText: "one", newText: "b" }],
      /isn't a file/,
    );
  });

  it("refuses to change a symbolic link, or a file behind one", async () => {
    await refused(
      [{ kind: "replace", path: "link.txt", oldText: "s", newText: "t" }],
      /isn't a file/,
    );
    await refused(
      [{ kind: "replace", path: "linkdir/secret.txt", oldText: "secret", newText: "t" }],
      /can't be read/,
    );
    await refused([{ kind: "delete", path: "linkdir/secret.txt" }], /can't be read/);
  });

  it("refuses a file that is binary, or not UTF-8", async () => {
    await put("data.bin", "a\u0000b");
    await refused([{ kind: "replace", path: "data.bin", oldText: "a", newText: "c" }], /as text/);
    await mkdir(root, { recursive: true });
    await writeFile(join(root, "latin.txt"), Buffer.from([0x63, 0xe9]));
    entries.push({ path: "latin.txt", kind: "file", sha: blobSha(Buffer.from([0x63, 0xe9])) });
    await refused([{ kind: "replace", path: "latin.txt", oldText: "c", newText: "d" }], /as text/);
  });

  it("refuses a file that is too large to change, or would become so", async () => {
    await put("big.txt", "x".repeat(256 * 1024 + 1));
    await refused([{ kind: "replace", path: "big.txt", oldText: "x", newText: "y" }], /too large/);
    await put("near.txt", `${"x".repeat(256 * 1024 - 1)}A`);
    await refused(
      [{ kind: "replace", path: "near.txt", oldText: "A", newText: "BB" }],
      /too large/,
    );
  });

  it.each([
    ["an existing path", "src/a.ts"],
    ["an existing path in another case", "SRC/A.ts"],
    ["an existing path that case folding makes the same", "CAF\u00c9.ts"],
    ["a directory", "src"],
    ["a directory in another case", "DIR"],
    ["a file as its parent", "src/a.ts/inner.ts"],
    ["a file as its parent, in another case", "SRC/A.ts/inner.ts"],
    ["a symbolic link", "link.txt"],
    ["an existing path under a compatibility form of a letter", "a\u017fsets.txt"],
  ])("refuses to create a path that collides with %s", async (_, path) => {
    await refused([{ kind: "create", path, content: "x" }], /collides/);
  });

  it("refuses a new path that collides with another new one", async () => {
    await refused(
      [
        { kind: "create", path: "n/File.ts", content: "a" },
        { kind: "create", path: "n/file.ts", content: "b" },
      ],
      /collides/,
    );
    await refused(
      [
        { kind: "create", path: "m", content: "a" },
        { kind: "create", path: "M/inner", content: "b" },
      ],
      /collides/,
    );
    await refused(
      [
        { kind: "create", path: "q/inner", content: "a" },
        { kind: "create", path: "Q", content: "b" },
      ],
      /collides/,
    );
  });

  it("refuses to change a deleted file, or to delete a changed one", async () => {
    await refused(
      [
        { kind: "delete", path: "src/b.ts" },
        { kind: "replace", path: "src/b.ts", oldText: "keep", newText: "x" },
      ],
      /was deleted/,
    );
    await refused(
      [
        { kind: "replace", path: "src/b.ts", oldText: "keep", newText: "x" },
        { kind: "delete", path: "src/b.ts" },
      ],
      /already changed/,
    );
    await refused(
      [
        { kind: "delete", path: "src/b.ts" },
        { kind: "create", path: "src/b.ts", content: "x" },
      ],
      /collides/,
    );
  });

  it("refuses a change set over the limits", async () => {
    const many = Array.from({ length: 21 }, (_, i) => ({
      kind: "create" as const,
      path: `gen/f${i}.ts`,
      content: "x",
    }));
    await refused(many, /limits/);
    const large = Array.from({ length: 5 }, (_, i) => ({
      kind: "create" as const,
      path: `gen/g${i}.ts`,
      content: "x".repeat(250 * 1024),
    }));
    await refused(large, /limits/);
  });

  it("says why in its own words", async () => {
    await expect(run([{ kind: "delete", path: "nope.ts" }])).rejects.toBeInstanceOf(EditError);
  });
});
