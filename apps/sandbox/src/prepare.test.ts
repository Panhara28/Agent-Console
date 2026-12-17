import { mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import type { SandboxInput, SourceEntry } from "@agent-console/shared";
import { type FixtureFiles, gitFixture } from "../../worker/test/git-fixture.js";
import { encodeInput, readInput } from "./input.js";
import { prepareSource } from "./prepare.js";

const LFS = `version https://git-lfs.github.com/spec/v1\noid sha256:${"a".repeat(64)}\nsize 1\n`;

async function fixtureInput(files: FixtureFiles) {
  const { commitSha, tree, tarball } = await gitFixture(files);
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
  return { input: { commitSha, entries } satisfies SandboxInput, tarball };
}

/** In small pieces, as from a pipe. */
const piped = (bytes: Buffer, size = 1_000) =>
  Readable.from(
    Array.from({ length: Math.ceil(bytes.length / size) }, (_, i) =>
      bytes.subarray(i * size, (i + 1) * size),
    ),
  );

describe("prepareSource", () => {
  let repository: string;
  beforeEach(async () => {
    repository = join(await mkdtemp(join(tmpdir(), "prepare-")), "repo");
    await mkdir(repository);
  });
  afterEach(() => rm(join(repository, ".."), { recursive: true, force: true }));

  const prepare = async (files: FixtureFiles, change?: (input: SandboxInput) => SandboxInput) => {
    const { input, tarball } = await fixtureInput(files);
    return prepareSource(piped(encodeInput(change?.(input) ?? input, tarball)), repository);
  };

  it("unpacks and checks an honest repository", async () => {
    const { message, input } = await prepare({
      "a.ts": "1",
      "assets/big.bin": LFS,
      "lib/b.ts": "2",
      "vendor/sub": { submodule: "b".repeat(40) },
    });
    expect(message).toEqual({
      type: "source_checked",
      check: {
        ok: true,
        files: 3,
        notReviewed: expect.arrayContaining([
          { path: "vendor/sub", reason: "submodule" },
          { path: "assets/big.bin", reason: "lfs_pointer" },
        ]),
      },
    });
    expect(input?.entries).toHaveLength(4);
    expect((await readdir(repository)).sort()).toEqual(["a.ts", "assets", "lib", "vendor"]);
  });

  it("fails a repository that hides a file with export-ignore", async () => {
    const { message } = await prepare({
      ".gitattributes": "hidden.ts export-ignore\n",
      "hidden.ts": "evil()",
      "a.ts": "1",
    });
    expect(message).toEqual({
      type: "source_checked",
      check: { ok: false, missing: ["hidden.ts"], changed: [], unexpected: [] },
    });
  });

  it("fails a repository that changes a file with export-subst", async () => {
    const { message } = await prepare({
      ".gitattributes": "a.ts export-subst\n",
      "a.ts": "const commit = '$Format:%H$';\n",
    });
    expect(message).toMatchObject({ check: { ok: false, changed: ["a.ts"] } });
  });

  it("refuses an archive of another commit", async () => {
    const { message } = await prepare({ "a.ts": "1" }, (input) => ({
      ...input,
      commitSha: "d".repeat(40),
    }));
    expect(message).toEqual({
      type: "archive_rejected",
      reason: "The archive is of another commit",
    });
  });

  it("refuses a broken archive with the extractor's reason", async () => {
    const { input } = await fixtureInput({ "a.ts": "1" });
    const { message } = await prepareSource(
      piped(encodeInput(input, Buffer.from("not gzip"))),
      repository,
    );
    expect(message).toEqual({
      type: "archive_rejected",
      reason: "The archive is not valid gzip data",
    });
  });

  it("cuts long lists of paths", async () => {
    const files = Object.fromEntries(Array.from({ length: 150 }, (_, i) => [`f${i}`, String(i)]));
    const { message } = await prepare(files, (input) => ({
      ...input,
      entries: input.entries.map((entry) => ({ ...entry, sha: "e".repeat(40) })),
    }));
    expect(message).toMatchObject({ check: { ok: false } });
    if (message.type === "source_checked" && !message.check.ok) {
      expect(message.check.changed).toHaveLength(100);
    }
  });
});

describe("readInput", () => {
  const input: SandboxInput = { commitSha: "a".repeat(40), entries: [] };
  const read = (bytes: Buffer, limits = { listBytes: 1_000, tarballBytes: 1_000 }) =>
    readInput(piped(bytes, 3), limits);
  const drain = async (stream: Readable) => {
    const chunks: Buffer[] = [];
    for await (const chunk of stream) chunks.push(chunk as Buffer);
    return Buffer.concat(chunks);
  };

  it("reads the list, then passes the tarball on", async () => {
    const result = await read(encodeInput(input, Buffer.from("tarball bytes")));
    expect(result.input).toEqual(input);
    expect((await drain(result.tarball)).toString()).toBe("tarball bytes");
  });

  it.each([
    ["an input that ends early", Buffer.from([0, 0])],
    ["a list longer than the input", Buffer.from([0, 0, 0, 50, 0x7b])],
    ["a list that is too large", Buffer.from([0, 1, 0, 0])],
    ["a list that isn't JSON", Buffer.concat([Buffer.from([0, 0, 0, 1]), Buffer.from("{")])],
  ])("refuses %s", async (_, bytes) => {
    await expect(read(bytes)).rejects.toThrow(/ended early|too large|not valid/);
  });

  it("refuses a list with unknown fields or unsafe values", async () => {
    for (const bad of [
      { ...input, extra: 1 },
      { ...input, commitSha: "main" },
    ]) {
      const bytes = encodeInput(bad as SandboxInput, Buffer.alloc(0));
      await expect(read(bytes)).rejects.toThrow("not valid");
    }
  });

  it("stops a tarball over the limit", async () => {
    const result = await read(encodeInput(input, Buffer.alloc(2_000)));
    await expect(drain(result.tarball)).rejects.toThrow("too large");
  });
});
