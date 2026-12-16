import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";

// Test only. The worker itself never runs git and never unpacks anything. These commands run on
// repositories that the tests write themselves.
const run = promisify(execFile);

const GIT_ENV = {
  PATH: process.env.PATH,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_SYSTEM: "/dev/null",
  GIT_AUTHOR_NAME: "Fixture",
  GIT_AUTHOR_EMAIL: "fixture@example.test",
  GIT_COMMITTER_NAME: "Fixture",
  GIT_COMMITTER_EMAIL: "fixture@example.test",
};

export interface GitFixture {
  commitSha: string;
  /** What GitHub's Git Trees API answers for the commit. */
  tree: { sha: string; truncated: boolean; tree: { path: string; mode: string; sha: string }[] };
  /** What GitHub's tarball endpoint sends: `git archive` with one directory at the top. */
  tarball: Buffer;
}

/** Files by path. `link` makes a symbolic link, `submodule` a commit of another repository. */
export type FixtureFiles = Record<string, string | { link: string } | { submodule: string }>;

export async function gitFixture(files: FixtureFiles): Promise<GitFixture> {
  const dir = await mkdtemp(join(tmpdir(), "agent-console-fixture-"));
  const git = async (...args: string[]) =>
    (
      await run("git", ["-C", dir, ...args], {
        env: GIT_ENV,
        encoding: "buffer",
        maxBuffer: 2 ** 28,
      })
    ).stdout;
  try {
    await git("init", "--quiet");
    for (const [path, content] of Object.entries(files)) {
      const target = join(dir, path);
      await mkdir(dirname(target), { recursive: true });
      if (typeof content === "string") await writeFile(target, content);
      else if ("link" in content) await symlink(content.link, target);
    }
    await git("add", "--all");
    for (const [path, content] of Object.entries(files)) {
      if (typeof content !== "string" && "submodule" in content) {
        await git("update-index", "--add", "--cacheinfo", `160000,${content.submodule},${path}`);
      }
    }
    await git("commit", "--quiet", "--message", "fixture");
    const commitSha = (await git("rev-parse", "HEAD")).toString().trim();
    const listed = (await git("ls-tree", "-r", "-t", "-z", "HEAD")).toString().split("\0");
    const tree = listed.filter(Boolean).map((line) => {
      const [info = "", path = ""] = line.split("\t");
      const [mode = "", , sha = ""] = info.split(" ");
      return { path, mode, sha };
    });
    const prefix = `Octo-Org-repo-${commitSha.slice(0, 7)}/`;
    const tarball = await git("archive", "--format=tar.gz", `--prefix=${prefix}`, "HEAD");
    return { commitSha, tree: { sha: commitSha, truncated: false, tree }, tarball };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/**
 * Unpacks a fixture's own tarball and passes the repository's root to `use`. The extractor for
 * untrusted tarballs comes with the sandbox (PR 3e).
 */
export async function withUnpacked<T>(
  tarball: Buffer,
  use: (root: string) => Promise<T>,
): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), "agent-console-unpacked-"));
  try {
    const archive = join(dir, "source.tar.gz");
    const target = join(dir, "source");
    await writeFile(archive, tarball);
    await mkdir(target);
    await run("tar", ["-xzf", archive, "-C", target]);
    const [top, ...others] = await readdir(target);
    if (top === undefined || others.length > 0) throw new Error("expected one top directory");
    return await use(join(target, top));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
