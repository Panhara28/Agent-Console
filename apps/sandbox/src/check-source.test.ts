import { execFileSync } from "node:child_process";
import { mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { type FixtureFiles, gitFixture, withUnpacked } from "../../worker/test/git-fixture.js";
import type { SourceCheck, SourceEntry } from "@agent-console/shared";
import { blobHash, checkSource } from "./check-source.js";

const LFS_POINTER = `version https://git-lfs.github.com/spec/v1\noid sha256:${"a".repeat(64)}\nsize 12345\n`;

/** Commits the files with real git, archives them as GitHub does, unpacks and checks. */
async function check(
  files: FixtureFiles,
  tamper?: (root: string) => Promise<unknown>,
): Promise<SourceCheck> {
  const { tree, tarball } = await gitFixture(files);
  const entries = tree.tree.flatMap(({ path, mode, sha }): SourceEntry[] =>
    mode === "040000"
      ? []
      : [
          {
            path,
            sha,
            kind: mode === "120000" ? "link" : mode === "160000" ? "submodule" : "file",
          },
        ],
  );
  return withUnpacked(tarball, async (root) => {
    await tamper?.(root);
    return checkSource(root, entries);
  });
}
const bad = (over: Partial<Extract<SourceCheck, { ok: false }>>) => ({
  ok: false,
  missing: [],
  changed: [],
  unexpected: [],
  ...over,
});

describe("checkSource", () => {
  it.each<[string, FixtureFiles]>([
    ["with CRLF line endings", { ".gitattributes": "p text eol=crlf\n", p: LFS_POINTER }],
    ["with CRLF in the commit", { p: LFS_POINTER.replaceAll("\n", "\r\n") }],
    ["with spaces around it", { p: `\n  ${LFS_POINTER}${" ".repeat(5_000)}` }],
    ["with an extension first", { p: `ext-0-x sha256:${"b".repeat(64)}\n${LFS_POINTER}` }],
    ["with an old address", { p: LFS_POINTER.replace("git-lfs", "hawser") }],
    [
      "with the oldest address",
      { p: LFS_POINTER.replace("https://git-lfs.github.com/spec/v1", "http://git-media.io/v/2") },
    ],
  ])("recognises a Git LFS pointer %s", async (_name, files) => {
    await expect(check(files)).resolves.toMatchObject({
      ok: true,
      notReviewed: [{ path: "p", reason: "lfs_pointer" }],
    });
  });

  it("never opens something that should be a file but isn't", async () => {
    await expect(
      check({ a: "x" }, async (root) => {
        await rm(join(root, "a"));
        execFileSync("mkfifo", [join(root, "a")]);
      }),
    ).resolves.toEqual(bad({ changed: ["a"] }));
  });

  it("hashes like git", () => {
    expect(blobHash(Buffer.from("hello\n"))).toBe("ce013625030ba8dba906f756967f9e9ca394464a");
  });

  it("accepts a complete, unchanged source", async () => {
    await expect(
      check({
        "README.md": "hello\n",
        "src/a b.ts": "x\r\ny\n",
        "src/empty": "",
        "ខ្មែរ.txt": "x",
        link: { link: "README.md" },
        outside: { link: "/etc/passwd" },
      }),
    ).resolves.toEqual({ ok: true, files: 6, notReviewed: [] });
  });

  it("finds files that export-ignore left out", async () => {
    await expect(
      check({
        ".gitattributes": "/hidden export-ignore\nbackdoor.ts export-ignore\n",
        "hidden/a.ts": "evil()",
        "src/backdoor.ts": "evil()",
        "src/ok.ts": "ok()",
      }),
    ).resolves.toEqual(bad({ missing: ["hidden/a.ts", "src/backdoor.ts"] }));
  });

  it("finds files that export-subst changed", async () => {
    await expect(
      check({ ".gitattributes": "a.ts export-subst\n", "a.ts": "run('$Format:%an$')\n" }),
    ).resolves.toEqual(bad({ changed: ["a.ts"] }));
  });

  it("accepts the two changes git makes to honest files", async () => {
    await expect(
      check({
        ".gitattributes": "*.bat text eol=crlf\n*.c ident\nboth.txt text eol=crlf ident\n",
        "run.bat": "echo 1\necho 2\n",
        "id.c": "/* $Id$ */\n",
        "both.txt": "$Id$\nx\n",
      }),
    ).resolves.toEqual({ ok: true, files: 4, notReviewed: [] });
  });

  it("accepts nothing else along with them", async () => {
    await expect(
      check({ ".gitattributes": "*.bat text eol=crlf\n", "run.bat": "echo 1\n" }, (root) =>
        writeFile(join(root, "run.bat"), "echo 2\r\n"),
      ),
    ).resolves.toEqual(bad({ changed: ["run.bat"] }));
    await expect(
      check({ "id.c": "$Id$\n" }, (root) =>
        writeFile(join(root, "id.c"), `$Id: ${"0".repeat(40)} $\n`),
      ),
    ).resolves.toEqual(bad({ changed: ["id.c"] }));
  });

  it("finds extra files, and files that became something else", async () => {
    await expect(
      check({ a: "x", b: "y", c: { link: "a" }, "d/e": "z" }, async (root) => {
        await writeFile(join(root, "extra"), "");
        await rm(join(root, "b"));
        await symlink("a", join(root, "b"));
        await rm(join(root, "c"));
        await writeFile(join(root, "c"), "a");
        await rm(join(root, "d"), { recursive: true });
        // A link to a directory that has the right content is still not the repository's directory.
        await mkdir(join(root, "elsewhere"));
        await writeFile(join(root, "elsewhere/e"), "z");
        await symlink("elsewhere", join(root, "d"));
      }),
    ).resolves.toEqual({
      ok: false,
      missing: ["d/e"],
      changed: ["b", "c"],
      unexpected: expect.arrayContaining(["extra", "d", "elsewhere/e"]),
    });
  });

  it("reports submodules and Git LFS pointers as not reviewed", async () => {
    await expect(
      check({
        "vendor/lib": { submodule: "1".repeat(40) },
        "model.bin": LFS_POINTER,
        "docs.md": `About LFS:\n${LFS_POINTER}`,
      }),
    ).resolves.toEqual({
      ok: true,
      files: 2,
      notReviewed: expect.arrayContaining([
        { path: "vendor/lib", reason: "submodule" },
        { path: "model.bin", reason: "lfs_pointer" },
      ]),
    });
  });
});
