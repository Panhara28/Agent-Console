import { generateKeyPairSync } from "node:crypto";
import type { ChangeFile } from "@agent-console/shared";
import type { AppConfig } from "../config/env";
import { type Fetch, GitHubAppClient, GitHubError } from "./github-app.client";
import { APP_EVENTS, APP_PERMISSIONS } from "./installation-rules";
import type { PublishInput } from "./publish";

const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const config = {
  GITHUB_APP_ID: 12345,
  GITHUB_APP_SLUG: "agent-console-test",
  GITHUB_APP_PRIVATE_KEY_BASE64: privateKey,
} as AppConfig;
const TOKEN = "ghs_publish-canary-token";
const h = (n: number) => n.toString(16).padStart(40, "0");
const BASE = h(1);
const COMMIT = h(2);

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });

interface Call {
  key: string;
  body: Record<string, unknown> | undefined;
  authorization: string;
}

const installation = {
  id: 77,
  suspended_at: null,
  permissions: APP_PERMISSIONS,
  events: APP_EVENTS,
};
const tree = (sha: string, entries: object[], truncated = false) =>
  json(200, { sha, truncated, tree: entries });
const blobEntry = (path: string, mode: string, n: number, type = "blob") => ({
  path,
  mode,
  type,
  sha: h(n),
});

function baseAnswers(): Record<string, () => Response> {
  return {
    "GET /repos/octo/hello/installation": () => json(200, installation),
    "POST /app/installations/77/access_tokens": () =>
      json(201, {
        token: TOKEN,
        expires_at: "2030-01-01T00:00:00Z",
        repositories: [{ id: 9, name: "Hello" }],
        permissions: { contents: "write", pull_requests: "write", metadata: "read" },
      }),
    "GET /repos/octo/hello": () =>
      json(200, { id: 9, name: "Hello", owner: { login: "Octo" }, default_branch: "main" }),
    [`GET /repos/octo/hello/git/commits/${BASE}`]: () =>
      json(200, { sha: BASE, tree: { sha: h(10) } }),
    [`GET /repos/octo/hello/git/trees/${h(10)}`]: () =>
      tree(h(10), [
        blobEntry("src", "040000", 11, "tree"),
        blobEntry("run.sh", "100755", 12),
        blobEntry("link", "120000", 13),
      ]),
    [`GET /repos/octo/hello/git/trees/${h(11)}`]: () =>
      tree(h(11), [blobEntry("a.ts", "100644", 14), blobEntry("old.ts", "100644", 15)]),
    "POST /repos/octo/hello/git/blobs": () => json(201, { sha: h(20) }),
    "POST /repos/octo/hello/git/trees": () => json(201, { sha: h(21) }),
    "POST /repos/octo/hello/git/commits": () => json(201, { sha: COMMIT }),
    "POST /repos/octo/hello/git/refs": () =>
      json(201, { ref: "refs/heads/agent-console/fix-r1", object: { sha: COMMIT } }),
    "POST /repos/octo/hello/pulls": () =>
      json(201, {
        number: 5,
        html_url: "https://github.com/octo/hello/pull/5",
        draft: true,
        head: { ref: "agent-console/fix-r1" },
      }),
    "DELETE /installation/token": () => new Response(null, { status: 204 }),
  };
}

function setup(over: Record<string, () => Response> = {}) {
  const answers = { ...baseAnswers(), ...over };
  const calls: Call[] = [];
  const fetch: Fetch = async (input, init) => {
    const key = `${init?.method ?? "GET"} ${new URL(String(input)).pathname}`;
    calls.push({
      key,
      body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
      authorization: new Headers(init?.headers).get("authorization") ?? "",
    });
    return answers[key]?.() ?? json(404, { message: "Not Found" });
  };
  return { calls, client: new GitHubAppClient(config, fetch) };
}

const file = (path: string, action: ChangeFile["action"], content = "new\n"): ChangeFile =>
  ({
    path,
    action,
    mode: "100644",
    ...(action === "delete" ? {} : { content }),
  }) as ChangeFile;

const input = (files: ChangeFile[]): PublishInput => ({
  installationId: 77,
  repositoryId: 9,
  owner: "octo",
  name: "hello",
  baseSha: BASE,
  branch: "agent-console/fix-r1",
  files,
  commitMessage: "Fix the thing",
  title: "Fix the thing",
  body: "Opened by Agent Console.",
});

const keys = (calls: Call[]) => calls.map((call) => call.key);
const writes = (calls: Call[]) =>
  keys(calls).filter((key) => key.startsWith("POST /repos") || key.startsWith("PATCH"));

async function failureOf(run: Promise<unknown>): Promise<GitHubError> {
  const err = await run.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(GitHubError);
  return err as GitHubError;
}

describe("GitHubAppClient.publishChange", () => {
  it("pushes the change to a new branch and opens a draft pull request, then revokes the token", async () => {
    const { calls, client } = setup();
    const pushed: string[] = [];
    const result = await client.publishChange(
      input([
        file("run.sh", "modify"),
        file("src/a.ts", "modify"),
        file("src/old.ts", "delete"),
        file("src/new.ts", "create", "héllo"),
      ]),
      async ({ branch }) => {
        pushed.push(`${branch} after ${calls.length} calls`);
      },
    );
    expect(result).toEqual({
      branch: "agent-console/fix-r1",
      commitSha: COMMIT,
      pullRequestNumber: 5,
      pullRequestUrl: "https://github.com/octo/hello/pull/5",
    });
    expect(keys(calls).filter((k) => k.startsWith("POST") || k.startsWith("DELETE"))).toEqual([
      "POST /app/installations/77/access_tokens",
      "POST /repos/octo/hello/git/blobs",
      "POST /repos/octo/hello/git/blobs",
      "POST /repos/octo/hello/git/blobs",
      "POST /repos/octo/hello/git/trees",
      "POST /repos/octo/hello/git/commits",
      "POST /repos/octo/hello/git/refs",
      "POST /repos/octo/hello/pulls",
      "DELETE /installation/token",
    ]);
    const body = (key: string) => calls.find((call) => call.key === key)?.body;
    expect(body("POST /app/installations/77/access_tokens")).toEqual({
      repository_ids: [9],
      permissions: { contents: "write", pull_requests: "write" },
    });
    expect(calls.find((c) => c.key.includes("git/blobs"))?.body).toEqual({
      content: Buffer.from("new\n").toString("base64"),
      encoding: "base64",
    });
    // The modes come from the reviewed tree, not from the change.
    expect(body("POST /repos/octo/hello/git/trees")).toEqual({
      base_tree: h(10),
      tree: [
        { path: "run.sh", mode: "100755", type: "blob", sha: h(20) },
        { path: "src/a.ts", mode: "100644", type: "blob", sha: h(20) },
        { path: "src/old.ts", mode: "100644", type: "blob", sha: null },
        { path: "src/new.ts", mode: "100644", type: "blob", sha: h(20) },
      ],
    });
    expect(body("POST /repos/octo/hello/git/commits")).toEqual({
      message: "Fix the thing",
      tree: h(21),
      parents: [BASE],
    });
    expect(body("POST /repos/octo/hello/git/refs")).toEqual({
      ref: "refs/heads/agent-console/fix-r1",
      sha: COMMIT,
    });
    expect(body("POST /repos/octo/hello/pulls")).toEqual({
      title: "Fix the thing",
      body: "Opened by Agent Console.",
      head: "agent-console/fix-r1",
      base: "main",
      draft: true,
    });
    // The branch is reported before the pull request is asked for.
    expect(pushed).toEqual([expect.stringContaining("agent-console/fix-r1 after")]);
    // The write token carries every call after the first.
    expect(calls.slice(2).every((call) => call.authorization === `bearer ${TOKEN}`)).toBe(true);
  });

  it.each([
    ["a file that isn't there", [file("src/nope.ts", "modify")]],
    ["a create over a file", [file("src/a.ts", "create")]],
    ["a symbolic link", [file("link", "modify")]],
    ["a directory delete", [file("src", "delete")]],
    ["a case clash", [file("SRC/x.ts", "create")]],
  ])("refuses %s before writing anything, and revokes the token", async (_name, files) => {
    const { calls, client } = setup();
    const err = await failureOf(client.publishChange(input(files)));
    expect(err.failure).toBe("change_refused");
    expect(writes(calls)).toEqual([]);
    expect(keys(calls).at(-1)).toBe("DELETE /installation/token");
  });

  it("refuses a branch that exists, and never touches it", async () => {
    const { calls, client } = setup({
      "POST /repos/octo/hello/git/refs": () => json(422, { message: "Reference already exists" }),
    });
    const err = await failureOf(client.publishChange(input([file("src/a.ts", "modify")])));
    expect(err).toMatchObject({ failure: "branch_exists", status: 422 });
    expect(keys(calls)).not.toContain("POST /repos/octo/hello/pulls");
    expect(keys(calls).some((key) => key.startsWith("PATCH"))).toBe(false);
    expect(keys(calls).at(-1)).toBe("DELETE /installation/token");
  });

  it("never falls back to a normal pull request when drafts aren't supported", async () => {
    const { calls, client } = setup({
      "POST /repos/octo/hello/pulls": () =>
        json(422, { message: "Draft pull requests are not supported in this repository" }),
    });
    const err = await failureOf(client.publishChange(input([file("src/a.ts", "modify")])));
    expect(err.failure).toBe("draft_unsupported");
    expect(keys(calls).filter((key) => key === "POST /repos/octo/hello/pulls")).toHaveLength(1);
    expect(keys(calls).at(-1)).toBe("DELETE /installation/token");
  });

  it("fails if GitHub answers with a pull request that isn't a draft", async () => {
    const { client } = setup({
      "POST /repos/octo/hello/pulls": () =>
        json(201, {
          number: 5,
          html_url: "https://github.com/octo/hello/pull/5",
          draft: false,
          head: { ref: "agent-console/fix-r1" },
        }),
    });
    const err = await failureOf(client.publishChange(input([file("src/a.ts", "modify")])));
    expect(err).toMatchObject({ failure: "not_draft", pullRequestNumber: 5 });
  });

  it("keeps going when recording the pushed branch fails", async () => {
    const { client } = setup();
    const result = await client.publishChange(input([file("src/a.ts", "modify")]), async () => {
      throw new Error("database down");
    });
    expect(result.pullRequestNumber).toBe(5);
  });

  it("refuses a directory too big for one answer as a refused change", async () => {
    const { calls, client } = setup({
      [`GET /repos/octo/hello/git/trees/${h(11)}`]: () =>
        new Response("x".repeat(1024 * 1024 + 1), { status: 200 }),
    });
    const err = await failureOf(client.publishChange(input([file("src/a.ts", "modify")])));
    expect(err.failure).toBe("change_refused");
    expect(writes(calls)).toEqual([]);
  });

  it.each([
    [
      "a token with more permissions",
      { contents: "write", pull_requests: "write", issues: "write", metadata: "read" },
    ],
    ["a token with workflows", { contents: "write", pull_requests: "write", workflows: "write" }],
    ["a token that can't write", { contents: "read", pull_requests: "write", metadata: "read" }],
    ["a token without pull requests", { contents: "write", metadata: "read" }],
  ])("refuses %s before reading or writing", async (_name, permissions) => {
    const { calls, client } = setup({
      "POST /app/installations/77/access_tokens": () =>
        json(201, {
          token: TOKEN,
          expires_at: "2030-01-01T00:00:00Z",
          repositories: [{ id: 9, name: "Hello" }],
          permissions,
        }),
    });
    expect(
      (await failureOf(client.publishChange(input([file("src/a.ts", "modify")])))).failure,
    ).toBe("mismatch");
    expect(writes(calls)).toEqual([]);
    expect(keys(calls).at(-1)).toBe("DELETE /installation/token");
  });

  it("refuses a token for more than one repository", async () => {
    const { calls, client } = setup({
      "POST /app/installations/77/access_tokens": () =>
        json(201, {
          token: TOKEN,
          expires_at: "2030-01-01T00:00:00Z",
          repositories: [
            { id: 9, name: "Hello" },
            { id: 10, name: "Other" },
          ],
          permissions: { contents: "write", pull_requests: "write", metadata: "read" },
        }),
    });
    expect(
      (await failureOf(client.publishChange(input([file("src/a.ts", "modify")])))).failure,
    ).toBe("mismatch");
    expect(writes(calls)).toEqual([]);
  });

  it("refuses a suspended or changed installation without asking for a token", async () => {
    const { calls, client } = setup({
      "GET /repos/octo/hello/installation": () =>
        json(200, { ...installation, suspended_at: "2030-01-01T00:00:00Z" }),
    });
    expect(
      (await failureOf(client.publishChange(input([file("src/a.ts", "modify")])))).failure,
    ).toBe("not_approved");
    expect(keys(calls)).toEqual(["GET /repos/octo/hello/installation"]);
  });

  it.each([
    ["a branch that isn't ours", { branch: "main" }],
    ["a branch with a trick", { branch: "agent-console/fix-../main" }],
    ["a hidden path", { files: [file(".github/workflows/x.yml", "create")] }],
    ["a path that leaves the repository", { files: [file("../x", "create")] }],
    ["a commit that isn't a full sha", { baseSha: "abc123" }],
    ["no files", { files: [] }],
    ["a path twice", { files: [file("src/a.ts", "modify"), file("SRC/A.ts", "delete")] }],
    ["a CI skip marker", { commitMessage: "Fix it [skip ci]" }],
    ["a CI skip marker in the title", { title: "Fix [CI SKIP]" }],
    ["a direction character", { body: "a\u202eb" }],
    [
      "more than a megabyte",
      {
        files: ["a", "b", "c", "d", "e"].map((n) =>
          file(`${n}.txt`, "create", "x".repeat(250_000)),
        ),
      },
    ],
  ])("refuses %s without calling GitHub", async (_name, over) => {
    const { calls, client } = setup();
    await expect(
      client.publishChange({ ...input([file("src/a.ts", "modify")]), ...over } as PublishInput),
    ).rejects.toThrow();
    expect(calls).toEqual([]);
  });

  it("never lets an error carry the token", async () => {
    const { client } = setup({
      "POST /repos/octo/hello/git/commits": () => json(500, { message: TOKEN }),
    });
    const err = await failureOf(client.publishChange(input([file("src/a.ts", "modify")])));
    expect(JSON.stringify([err.message, err.stack, err.failure])).not.toContain(TOKEN);
  });
});
