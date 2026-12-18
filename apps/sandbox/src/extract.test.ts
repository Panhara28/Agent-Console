import { lstat, mkdir, mkdtemp, readFile, readdir, readlink, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { gzipSync } from "node:zlib";
import { gitFixture } from "../../worker/test/git-fixture.js";
import { ArchiveError, EXTRACT_LIMITS, type ExtractLimits, extractSource } from "./extract.js";
import { COMMIT, dir, file, link, pax, repo, START, tar, TOP } from "./testing/tar.js";

describe("extractSource", () => {
  let base: string;
  let target: string;
  let outside: string;

  beforeEach(async () => {
    base = await mkdtemp(join(tmpdir(), "extract-"));
    target = join(base, "work", "repo");
    outside = join(base, "outside");
    await mkdir(target, { recursive: true });
    await mkdir(outside);
  });
  afterEach(() => rm(base, { recursive: true, force: true }));

  const extract = (gzipped: Buffer, limits?: Partial<ExtractLimits>) =>
    extractSource(Readable.from([gzipped]), target, { ...EXTRACT_LIMITS, ...limits });
  const refused = async (gzipped: Buffer, message: RegExp, limits?: Partial<ExtractLimits>) => {
    const error = await extract(gzipped, limits).catch((err: unknown) => err);
    expect(error).toBeInstanceOf(ArchiveError);
    expect((error as Error).message).toMatch(message);
    await rm(target, { recursive: true });
    await mkdir(target);
  };
  /** Nothing was written next to the target, or above it. */
  const nothingOutside = async () => {
    expect(await readdir(outside)).toEqual([]);
    expect((await readdir(base)).sort()).toEqual(["outside", "work"]);
    expect(await readdir(join(base, "work"))).toEqual(["repo"]);
  };

  it("unpacks what git archive writes, without its top-level directory", async () => {
    const fixture = await gitFixture({
      "README.md": "hello\n",
      "src/a.ts": "export const a = 1;\n",
      "bin/run": "#!/bin/sh\n",
      [`deep/${"d".repeat(120)}/${"f".repeat(120)}.txt`]: "long path\n",
      "docs/link": { link: "../README.md" },
      [`long-link`]: { link: `deep/${"d".repeat(120)}/${"f".repeat(120)}.txt` },
      "ünïcode/名前.txt": "x",
    });
    const result = await extract(fixture.tarball);
    expect(result).toEqual({ commitSha: fixture.commitSha, files: 5, links: 2, directories: 6 });
    expect(await readFile(join(target, "README.md"), "utf8")).toBe("hello\n");
    expect(await readlink(join(target, "docs/link"))).toBe("../README.md");
    expect(await readFile(join(target, "long-link"), "utf8")).toBe("long path\n");
    expect(await readFile(join(target, "ünïcode/名前.txt"), "utf8")).toBe("x");
    await nothingOutside();
  });

  it("drops every mode bit but the executable one", async () => {
    await extract(repo(file("run", "x", { mode: 0o7777 }), file("plain", "x", { mode: 0o4666 })));
    expect((await stat(join(target, "run"))).mode & 0o7777).toBe(0o755);
    expect((await stat(join(target, "plain"))).mode & 0o7777).toBe(0o644);
  });

  describe("refuses paths that leave the repository", () => {
    it.each([
      ["..", `${TOP}/../escape`],
      ["deeper ..", `${TOP}/a/../../escape`],
      ["an absolute path", "/tmp/escape"],
      ["an absolute path inside", `${TOP}//escape`],
      ["a path without the top directory", "escape"],
      ["another top directory", "other/escape"],
      [". parts", `${TOP}/./escape`],
      ["a trailing ..", `${TOP}/..`],
    ])("%s", async (_, name) => {
      await refused(repo({ name, data: "x" }), /absolute|'\.\.'|top-level|outside/);
      await nothingOutside();
    });

    it("in an extended header too", async () => {
      const escape = { name: "PaxHeader", type: "x", data: pax({ path: `${TOP}/../escape` }) };
      await refused(repo(escape, file("harmless")), /'\.\.'/);
      await nothingOutside();
    });

    it("in the prefix field too", async () => {
      await refused(repo({ name: "escape", prefix: `${TOP}/..`, data: "x" }), /'\.\.'/);
    });

    it.each([
      ["%2e%2e", "%2e%2e/x"],
      ["fullwidth dots", "．．/x"],
      ["a two-dot leader", "‥/x"],
      ["one-dot leaders", "․․/x"],
      ["backslashes", "..\\..\\x"],
    ])("but %s is only a name, and stays inside", async (_, path) => {
      const parent = path.split("/").slice(0, -1).join("/");
      await extract(repo(...(parent ? [dir(parent)] : []), file(path)));
      expect(await readFile(join(target, path), "utf8")).toBe("x");
      await nothingOutside();
    });

    it("refuses a name that isn't UTF-8", async () => {
      const name = Buffer.concat([Buffer.from(`${TOP}/`), Buffer.from([0xc0, 0xae, 0xc0, 0xae])]);
      await refused(repo({ name, data: "x" }), /UTF-8/);
    });
  });

  describe("links", () => {
    it("refuses a symbolic link that points outside", async () => {
      await refused(repo(link("l", "../../outside")), /outside the repository/);
      await refused(repo(link("l", "/etc/passwd")), /absolute/);
      await refused(repo(dir("a"), link("a/l", "../..")), /outside the repository/);
    });

    it("refuses chains of links that lead outside", async () => {
      // Each looks harmless alone: "s/../x" seems to stay inside, but s is the root itself.
      await refused(repo(link("s", "."), link("l", "s/../outside")), /outside the repository/);
      await refused(repo(dir("a"), link("a/up", ".."), link("l", "a/up/a/up/..")), /outside/);
      await refused(repo(link("one", "two"), link("two", "../x")), /outside/);
    });

    it("refuses links that take too long to check", async () => {
      // Each link climbs down and back up a long path before it reaches the next one: every
      // limit holds, but checking them all took minutes before the work was capped.
      const climb = `${"a/".repeat(200)}${"../".repeat(200)}`;
      // In chains of 30, below the limit of 40 links in one path. Ten chains already need about
      // 1.9 million steps, so the archive stays small enough for a slow CI runner.
      // The targets are longer than the header's field, so each goes in an extended header.
      const links = Array.from({ length: 300 }, (_, i) => [
        {
          name: "PaxHeader",
          type: "x",
          data: pax({ linkpath: (i + 1) % 30 === 0 ? `${climb}f` : `${climb}k${i + 1}` }),
        },
        link(`k${i}`, ""),
      ]).flat();
      const started = Date.now();
      await refused(repo(...links, file("f")), /take too long/);
      expect(Date.now() - started).toBeLessThan(15_000);
    }, 30_000);

    it("refuses links that form a loop", async () => {
      await refused(repo(link("a", "b"), link("b", "a")), /loop/);
    });

    it("accepts links that stay inside, also through other links", async () => {
      await extract(
        repo(
          dir("a"),
          file("a/f"),
          link("to-a", "a"),
          link("l", "to-a/../a/f"),
          link("gone", "nothing"),
        ),
      );
      expect(await readFile(join(target, "l"), "utf8")).toBe("x");
    });

    it("refuses every hard link", async () => {
      await refused(repo(file("f"), link("h", `${TOP}/f`, "1")), /type isn't supported/);
      await refused(repo(link("h", "/etc/passwd", "1")), /type isn't supported/);
    });

    it("never writes through a link", async () => {
      await refused(repo(link("l", "."), file("l/f")), /isn't a directory/);
      const outsideLink = repo(link("l", "../../outside"), file("l/f"));
      await expect(extract(outsideLink)).rejects.toThrow(ArchiveError);
      await nothingOutside();
    });

    it("never writes over a link, or anything else", async () => {
      await refused(repo(link("f", "x"), file("f")), /same path twice/);
      await nothingOutside();
    });

    it("refuses an entry whose directory wasn't written first", async () => {
      await refused(repo(file("a/f")), /missing/);
    });
  });

  describe("duplicates", () => {
    it.each([
      ["two files", [file("f", "one"), file("f", "two")]],
      ["a file and a directory", [file("f"), dir("f")]],
      ["two directories", [dir("d"), dir("d")]],
      ["the top directory again", [dir("d"), { name: `${TOP}/`, type: "5" }]],
    ])("refuses %s with the same path", async (_, entries) => {
      await refused(repo(...entries), /same path twice|outside the top/);
    });
  });

  describe("headers", () => {
    it("reads long names from PAX headers, and refuses unknown keys", async () => {
      const long = `${"n".repeat(200)}.txt`;
      await extract(
        repo(
          { name: "PaxHeader", type: "x", data: pax({ path: `${TOP}/${long}` }) },
          file("short"),
        ),
      );
      expect(await readdir(target)).toEqual([long]);
      await rm(target, { recursive: true });
      await mkdir(target);
      for (const key of ["size", "GNU.sparse.map", "SCHILY.xattr.user.x", "uid", "mtime"]) {
        const extended = { name: "PaxHeader", type: "x", data: pax({ [key]: "1" }) };
        await refused(repo(extended, file("f")), /isn't understood/);
      }
    });

    it.each([
      ["a wrong record length", "8 path=x\n"],
      ["a record without a newline", "11 path=xy "],
      ["a length past the end", "99 path=x\n"],
      ["a key twice", `${pax({ path: `${TOP}/a` })}${pax({ path: `${TOP}/b` })}`],
    ])("refuses an extended header with %s", async (_, data) => {
      await refused(repo({ name: "PaxHeader", type: "x", data }, file("f")), /extended header/);
    });

    it("refuses a link target in a header for a file", async () => {
      const extended = { name: "PaxHeader", type: "x", data: pax({ linkpath: "/etc/passwd" }) };
      await refused(repo(extended, file("f")), /link target/);
    });

    it("refuses a global header that isn't first, or has no commit", async () => {
      const global = { name: "g", type: "g", data: pax({ comment: COMMIT }) };
      await refused(repo(global), /global header/);
      const [, top] = START;
      const noCommit = { name: "g", type: "g", data: pax({ comment: "anything" }) };
      await refused(gzipSync(tar([noCommit, top ?? dir("x")])), /no commit/);
      await refused(gzipSync(tar([top ?? dir("x")])), /not a commit's tarball/);
    });

    it.each([
      ["GNU long names", "L"],
      ["GNU long link names", "K"],
      ["sparse files", "S"],
      ["character devices", "3"],
      ["block devices", "4"],
      ["FIFOs", "6"],
      ["contiguous files", "7"],
      ["sockets and anything else", "s"],
      ["GNU volume headers", "V"],
    ])("refuses %s", async (_, type) => {
      await refused(
        repo({ name: `${TOP}/x`, type, data: "././@LongLink" }),
        /type isn't supported/,
      );
    });

    it.each([
      ["the GNU magic", { magic: "ustar  \0" }],
      ["no magic (old tar)", { magic: "\0".repeat(8) }],
      ["a wrong checksum", { checksum: (sum: number) => sum + 1 }],
      ["a base-256 size", { size: "\x80\0\0\0\0\0\0\0\0\0\x01\0" }],
      ["a negative size", { size: "-0000000001\0" }],
      ["a size with letters", { size: "0000000001x\0" }],
    ])("refuses a header with %s", async (_, over) => {
      await refused(repo(file("f", "x", over)), /ustar|checksum|number/);
    });
  });

  describe("sizes", () => {
    it("refuses a size that claims more than is there", async () => {
      await refused(
        gzipSync(tar([...START, file("f", "x", { size: 5_000 })], { end: false })),
        /truncated/,
      );
    });

    it("refuses a size that claims less than is there", async () => {
      // The rest of the content is then read as the next header.
      await refused(repo(file("f", "y".repeat(2_000), { size: 1 })), /checksum|number|ustar/);
    });

    it("counts real bytes against the limits", async () => {
      await refused(repo(file("big", "x".repeat(2_000))), /size limit/, { fileBytes: 1_000 });
      await refused(
        repo(file("a", "x".repeat(800)), file("b", "x".repeat(800))),
        /more than the limit/,
        {
          unpackedBytes: 1_000,
        },
      );
      await refused(repo(file("a"), file("b"), link("c", "a")), /too many files/, { files: 2 });
      await refused(repo(dir("a"), dir("b")), /too many directories/, { directories: 1 });
      await refused(repo(file("a".repeat(30))), /too long/, { pathBytes: 20 });
      await refused(repo(link("l", "a".repeat(30))), /too long/, { pathBytes: 20 });
      const longName = pax({ path: `${TOP}/${"n".repeat(256)}` });
      await refused(repo({ name: "PaxHeader", type: "x", data: longName }, file("f")), /too long/);
    });

    it("stops a zip bomb at the limit of decompressed bytes", async () => {
      const zeros = gzipSync(Buffer.alloc(64 * 1024 * 1024));
      expect(zeros.length).toBeLessThan(100_000);
      const bomb = Buffer.concat([gzipSync(tar(START, { end: false })), zeros]);
      await refused(bomb, /more than the limit/, { decompressedBytes: 10 * 1024 * 1024 });
      const contentBomb = repo(file("f", Buffer.alloc(30 * 1024 * 1024)));
      await refused(contentBomb, /more than the limit|size limit/, {
        decompressedBytes: 10 * 1024 * 1024,
      });
    });
  });

  describe("broken archives", () => {
    const whole = repo(file("f", "x".repeat(5_000)));

    it("refuses a truncated archive, wherever it is cut", async () => {
      const raw = tar([...START, file("f", "x".repeat(5_000))]);
      for (const at of [0, 100, 512, 1_100, 2_000, raw.length - 1_024, raw.length - 512]) {
        await refused(gzipSync(raw.subarray(0, at)), /truncated|end is broken/);
      }
      await refused(whole.subarray(0, whole.length - 10), /not valid gzip/);
    });

    it("refuses data that isn't gzip, or follows it", async () => {
      await refused(tar(START), /not valid gzip/);
      await refused(Buffer.concat([whole, Buffer.from("more")]), /not valid gzip/);
      await refused(
        gzipSync(Buffer.concat([tar(START), Buffer.from("more")])),
        /followed by other data/,
      );
    });

    it("accepts zeros after the end, as git archive pads", async () => {
      await extract(gzipSync(Buffer.concat([tar(START), Buffer.alloc(9_216)])));
    });

    it("needs an empty target", async () => {
      await mkdir(join(target, "x"));
      await expect(extract(repo())).rejects.toThrow("not empty");
    });
  });

  it("leaves nothing but directories, files and links", async () => {
    await extract(repo(dir("d"), file("d/f"), link("l", "d")));
    for (const name of ["d", "d/f", "l"]) {
      const entry = await lstat(join(target, name));
      expect(entry.isDirectory() || entry.isFile() || entry.isSymbolicLink()).toBe(true);
    }
  });
});
