import { inspect } from "node:util";
import type { SourceTokenResponse } from "@agent-console/shared";
import type { Fetch } from "../http.js";
import { GitHubSource, SourceError, type SourceLimits } from "./github-source.js";

const TOKEN = "ghs_unit-test-canary";
const SHA = "a".repeat(40);
const BLOB = "b".repeat(40);
// For a private repository this query string gives access on its own.
const DOWNLOAD = `https://codeload.github.com/o/r/legacy.tar.gz/${SHA}?token=url-canary`;
const grant: SourceTokenResponse = {
  token: TOKEN,
  expiresAt: "2026-12-16T00:00:00.000Z",
  owner: "Octo-Org",
  name: "a.repo_1",
  commitSha: SHA,
};
const TREE = `GET https://api.github.com/repos/Octo-Org/a.repo_1/git/trees/${SHA}?recursive=1`;
const TARBALL = `GET https://api.github.com/repos/Octo-Org/a.repo_1/tarball/${SHA}`;
const FILE = `GET ${DOWNLOAD}`;
const REVOKE = "DELETE https://api.github.com/installation/token";

const tree = (entries: object[], over: object = {}) =>
  Response.json({ sha: SHA, url: "x", truncated: false, tree: entries, ...over });
const file = (path: string, over: object = {}) => ({
  path,
  mode: "100644",
  type: "blob",
  sha: BLOB,
  size: 1,
  ...over,
});
const redirect = (location?: string, status = 302) =>
  new Response(null, { status, headers: location === undefined ? {} : { location } });
const endless = () =>
  new Response(new ReadableStream({ pull: (c) => c.enqueue(new Uint8Array(1_000)) }));

type Answers = Record<string, (init: RequestInit | undefined) => Response | Promise<Response>>;

function setup(over: Answers = {}, limits: Partial<SourceLimits> = {}) {
  const calls: { call: string; headers: Headers; redirect: string | undefined }[] = [];
  const logged: unknown[] = [];
  const answers: Answers = {
    [TREE]: () => tree([file("src/a.ts")]),
    [TARBALL]: () => redirect(DOWNLOAD),
    [FILE]: () => new Response("not opened"),
    [REVOKE]: () => new Response(null, { status: 204 }),
    ...over,
  };
  const fetch: Fetch = async (input, init) => {
    const call = `${init?.method} ${String(input)}`;
    calls.push({ call, headers: new Headers(init?.headers), redirect: init?.redirect });
    const answer = answers[call];
    if (!answer) throw new Error(`unexpected call ${call}`);
    return answer(init);
  };
  const source = new GitHubSource({ fetch, limits, log: (...args) => void logged.push(args) });
  return { source, calls, logged, names: () => calls.map(({ call }) => call) };
}

describe("GitHubSource", () => {
  it("reads the list, follows the one redirect without the token, then revokes it", async () => {
    const { source, calls, names, logged } = setup({
      [TREE]: () =>
        tree([
          file("src", { mode: "040000", type: "tree" }),
          file("src/a.ts"),
          file("run.sh", { mode: "100755" }),
          file("link", { mode: "120000" }),
          file("lib", { mode: "160000", type: "commit" }),
        ]),
    });
    await expect(source.download(grant)).resolves.toEqual({
      commitSha: SHA,
      entries: [
        { path: "src/a.ts", kind: "file", sha: BLOB },
        { path: "run.sh", kind: "file", sha: BLOB },
        { path: "link", kind: "link", sha: BLOB },
        { path: "lib", kind: "submodule", sha: BLOB },
      ],
      tarball: Buffer.from("not opened"),
    });
    expect(names()).toEqual([TREE, TARBALL, FILE, REVOKE]);
    expect(calls.map(({ headers }) => headers.get("authorization"))).toEqual([
      `Bearer ${TOKEN}`,
      `Bearer ${TOKEN}`,
      null,
      `Bearer ${TOKEN}`,
    ]);
    expect(calls.every((call) => call.redirect === "manual")).toBe(true);
    expect(logged).toEqual([]);
  });

  it.each([
    ["another host", "https://evil.example/x"],
    ["a lookalike host", "https://codeload.github.com.evil.example/x"],
    ["the API itself", `https://api.github.com/repos/o/r/tarball/${SHA}`],
    ["plain http", "http://codeload.github.com/x"],
    ["another port", "https://codeload.github.com:8443/x"],
    ["credentials in the URL", "https://u:p@codeload.github.com/x"],
    ["a relative target", "/x"],
    ["no target", undefined],
  ])("refuses a redirect to %s", async (_name, location) => {
    const { source, names } = setup({ [TARBALL]: () => redirect(location) });
    await expect(source.download(grant)).rejects.toThrow("unexpected place");
    expect(names()).toEqual([TREE, TARBALL, REVOKE]);
  });

  it.each([
    ["a second redirect", { [FILE]: () => redirect(DOWNLOAD) }],
    ["a permanent redirect", { [TARBALL]: () => redirect(DOWNLOAD, 301) }],
    ["a tarball without the redirect", { [TARBALL]: () => new Response("x") }],
    ["a redirected file list", { [TREE]: () => redirect(DOWNLOAD) }],
    ["a missing commit", { [TREE]: () => new Response(null, { status: 404 }) }],
    ["an empty tarball", { [FILE]: () => new Response("") }],
    [
      "a body that fetch would decompress",
      { [FILE]: () => new Response("x", { headers: { "content-encoding": "gzip" } }) },
    ],
    ["a failed connection", { [FILE]: () => Promise.reject(new Error(`no route: ${DOWNLOAD}`)) }],
    ["too many bytes of source", { [FILE]: endless }],
    ["too many bytes of list", { [TREE]: endless }],
  ] satisfies [string, Answers][])("fails on %s, and revokes the token", async (_name, over) => {
    const { source, names, logged } = setup(over, { tarballBytes: 5_000, fileListBytes: 5_000 });
    const error: unknown = await source.download(grant).catch((err: unknown) => err);
    expect(error).toBeInstanceOf(SourceError);
    expect(names().at(-1)).toBe(REVOKE);
    expect(inspect([error, logged], { depth: 10, showHidden: true })).not.toContain("canary");
  });

  it.each([
    ["a truncated list", tree([], { truncated: true }), "too many files"],
    ["more files than the limit", tree([file("a"), file("b"), file("c")]), "more than 2 files"],
    ["a path twice", tree([file("a"), file("a")]), "twice"],
    ["a path that climbs", tree([file("a/../../b")]), "isn't valid"],
    ["an absolute path", tree([file("/etc/passwd")]), "isn't valid"],
    ["a path with a NUL", tree([file("a\0b")]), "isn't valid"],
    ["a path over the limit", tree([file("a".repeat(21))]), "isn't valid"],
    ["an unknown mode", tree([file("a", { mode: "100600" })]), "isn't valid"],
    ["a bad hash", tree([file("a", { sha: "B" })]), "isn't valid"],
    ["no list", Response.json({ message: "x" }), "isn't valid"],
    ["no JSON", new Response("<html>"), "isn't valid"],
  ])("refuses %s before it downloads anything", async (_name, answer, message) => {
    const { source, names } = setup({ [TREE]: () => answer }, { files: 2, pathLength: 20 });
    await expect(source.download(grant)).rejects.toThrow(message);
    expect(names()).toEqual([TREE, REVOKE]);
  });

  it.each([
    { owner: "..", name: "x" },
    { owner: "a/b", name: "x" },
    { owner: "a", name: ".." },
    { owner: "a", name: "b?c" },
  ])("never sends the token for %j", async (over) => {
    const { source, names } = setup();
    await expect(source.download({ ...grant, ...over })).rejects.toThrow("name isn't valid");
    expect(names()).toEqual([REVOKE]);
  });

  it("stops at the time limit or when the job stops, and still revokes the token", async () => {
    const hanging: Answers = {
      [FILE]: (init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
        }),
    };
    const slow = setup(hanging, { downloadMs: 20 });
    await expect(slow.source.download(grant)).rejects.toThrow("in time");
    expect(slow.names().at(-1)).toBe(REVOKE);

    const job = new AbortController();
    const stopped = setup({
      ...hanging,
      [REVOKE]: (init) => new Response(null, { status: init?.signal?.aborted ? 500 : 204 }),
    });
    const download = stopped.source.download(grant, job.signal);
    setTimeout(() => job.abort(), 20);
    await expect(download).rejects.toBeInstanceOf(SourceError);
    expect(stopped.names().at(-1)).toBe(REVOKE);
    expect(stopped.logged).toEqual([]);
  });

  it("returns the source even when the token can't be revoked, and logs that", async () => {
    const { source, logged } = setup({ [REVOKE]: () => Promise.reject(new Error(TOKEN)) });
    await expect(source.download(grant)).resolves.toMatchObject({ commitSha: SHA });
    expect(logged).toEqual([["warn", expect.stringContaining("couldn't be revoked")]]);
  });
});
