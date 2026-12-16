import { createVerify, generateKeyPairSync } from "node:crypto";
import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { inspect } from "node:util";
import { Logger } from "@nestjs/common";
import type { AppConfig } from "../config/env";
import {
  type Fetch,
  GITHUB_MAX_RESPONSE_BYTES,
  GitHubAppClient,
  GitHubError,
  guardedFetch,
} from "./github-app.client";
import { APP_EVENTS, APP_PERMISSIONS } from "./installation-rules";

const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const config = {
  GITHUB_APP_ID: 12345,
  GITHUB_APP_SLUG: "agent-console-test",
  GITHUB_APP_PRIVATE_KEY_BASE64: privateKey,
} as AppConfig;
const TOKEN = "ghs_unit-test-canary-token";

interface Call {
  method: string;
  url: string;
  authorization: string;
  redirect: string | undefined;
  body: unknown;
}

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", ...headers },
  });

function fakeGitHub(answers: Record<string, () => Response | Promise<Response>>) {
  const calls: Call[] = [];
  const fetch: Fetch = async (input, init) => {
    const { pathname } = new URL(String(input));
    const headers = new Headers(init?.headers);
    calls.push({
      method: init?.method ?? "GET",
      url: String(input),
      authorization: headers.get("authorization") ?? "",
      redirect: init?.redirect,
      body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
    });
    const answer = answers[`${init?.method} ${pathname}`];
    return answer ? answer() : json(404, { message: "Not Found" });
  };
  return { calls, client: new GitHubAppClient(config, fetch) };
}

const FIND = "GET /repos/octo/hello/installation";
const TOKENS = "POST /app/installations/77/access_tokens";
const READ = "GET /repos/octo/hello";
const installation = {
  id: 77,
  suspended_at: null,
  permissions: APP_PERMISSIONS,
  events: APP_EVENTS,
};
const issueToken = (over: object = {}) =>
  json(201, {
    token: TOKEN,
    expires_at: "2030-01-01T00:00:00Z",
    repositories: [{ id: 9, name: "Hello" }],
    ...over,
  });
const repository = { id: 9, name: "Hello", owner: { login: "Octo" }, default_branch: "main" };

async function failureOf(run: Promise<unknown>): Promise<GitHubError> {
  const err = await run.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(GitHubError);
  return err as GitHubError;
}

describe("GitHubAppClient", () => {
  it("finds the installation with a short-lived JWT signed by the App's key", async () => {
    const { calls, client } = fakeGitHub({ [FIND]: () => json(200, installation) });
    expect(await client.findInstallation("octo", "hello")).toEqual({
      id: 77,
      suspended: false,
      permissions: APP_PERMISSIONS,
      events: APP_EVENTS,
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      url: "https://api.github.com/repos/octo/hello/installation",
      redirect: "manual",
    });
    const [head = "", body = "", signature = ""] = (calls[0]?.authorization ?? "")
      .replace(/^bearer /, "")
      .split(".");
    expect(
      createVerify("RSA-SHA256")
        .update(`${head}.${body}`)
        .verify(publicKey, signature, "base64url"),
    ).toBe(true);
    const claims = JSON.parse(Buffer.from(body, "base64url").toString()) as Record<string, number>;
    expect(claims.iss).toBe(12345);
    expect((claims.exp ?? 0) - Date.now() / 1000).toBeLessThanOrEqual(600);
  });

  it("reads a repository with a token for that repository's metadata only, never reused", async () => {
    const { calls, client } = fakeGitHub({
      [TOKENS]: () => issueToken(),
      [READ]: () => json(200, repository),
    });
    for (let i = 0; i < 2; i++) {
      expect(await client.readRepository(77, "octo", "hello")).toEqual({
        id: 9,
        owner: "Octo",
        name: "Hello",
        defaultBranch: "main",
      });
    }
    expect(calls.map((c) => c.method)).toEqual(["POST", "GET", "POST", "GET"]);
    expect(calls[0]?.body).toEqual({ repositories: ["hello"], permissions: { metadata: "read" } });
    expect(calls[1]?.authorization).toBe(`bearer ${TOKEN}`);
    expect(inspect(client, { depth: 10, showHidden: true })).not.toContain(TOKEN);
  });

  it("answers null when the App isn't installed", async () => {
    expect(await fakeGitHub({}).client.findInstallation("octo", "hello")).toBeNull();
  });

  it.each<[string, () => Response | Promise<Response>, string, number | undefined]>([
    ["bad credentials", () => json(401, { message: "canary" }), "refused", 401],
    ["a rate limit", () => json(429, { message: "canary" }), "unavailable", 429],
    ["an outage", () => json(503, { message: "canary" }), "unavailable", 503],
    ["a network error", () => Promise.reject(new TypeError("canary")), "unavailable", undefined],
    ["an unexpected body", () => json(200, { id: "canary" }), "unavailable", undefined],
    [
      "a redirect",
      () => json(301, {}, { location: "https://api.github.com/repositories/1" }),
      "redirected",
      undefined,
    ],
  ])(
    "turns %s into an error without details, after one try",
    async (_name, answer, kind, status) => {
      const { calls, client } = fakeGitHub({ [FIND]: answer });
      const err = await failureOf(client.findInstallation("octo", "hello"));
      expect(err).toMatchObject({ failure: kind, status });
      expect(calls).toHaveLength(1);
      const printed = inspect(err, { depth: 10, showHidden: true });
      expect(printed).not.toContain("canary");
      expect(printed).not.toMatch(/bearer/i);
    },
  );

  it("doesn't leak the token when reading the repository fails", async () => {
    const { client } = fakeGitHub({ [TOKENS]: () => issueToken(), [READ]: () => json(500, {}) });
    const err = await failureOf(client.readRepository(77, "octo", "hello"));
    expect(inspect(err, { depth: 10, showHidden: true })).not.toContain(TOKEN);
  });

  it.each<[string, object, string]>([
    ["no repository", { repositories: undefined }, "mismatch"],
    ["another repository", { repositories: [{ id: 10, name: "Hello" }] }, "mismatch"],
    [
      "two repositories",
      {
        repositories: [
          { id: 9, name: "Hello" },
          { id: 10, name: "x" },
        ],
      },
      "mismatch",
    ],
    ["no token value", { token: undefined }, "unavailable"],
  ])("refuses a token answer with %s", async (_name, over, failure) => {
    const { client } = fakeGitHub({
      [TOKENS]: () => issueToken(over),
      [READ]: () => json(200, repository),
    });
    expect(await failureOf(client.readRepository(77, "octo", "hello"))).toMatchObject({ failure });
  });

  describe("createSourceToken", () => {
    const REF = "GET /repos/octo/hello/git/ref/heads%2Fmain";
    const REVOKE = "DELETE /installation/token";
    const sha = "a".repeat(40);
    const target = { installationId: 77, repositoryId: 9, owner: "octo", name: "hello" };
    const answers = {
      [FIND]: () => json(200, installation),
      [TOKENS]: () => issueToken({ permissions: { contents: "read", metadata: "read" } }),
      [READ]: () => json(200, repository),
      [REF]: () => json(200, { object: { type: "commit", sha } }),
      [REVOKE]: () => new Response(null, { status: 204 }),
    };
    const called = (calls: Call[]) => calls.map((c) => `${c.method} ${new URL(c.url).pathname}`);

    it("asks for contents: read on one repository id, and returns the branch's commit", async () => {
      const { calls, client } = fakeGitHub(answers);
      expect(await client.createSourceToken(target)).toEqual({
        token: TOKEN,
        expiresAt: "2030-01-01T00:00:00Z",
        owner: "Octo",
        name: "Hello",
        commitSha: sha,
      });
      expect(called(calls)).toEqual([FIND, TOKENS, READ, REF]);
      expect(calls[1]?.body).toEqual({ repository_ids: [9], permissions: { contents: "read" } });
    });

    it.each([
      ["another installation", { ...installation, id: 78 }],
      ["a suspended one", { ...installation, suspended_at: "2030-01-01T00:00:00Z" }],
      [
        "extra permissions",
        { ...installation, permissions: { ...APP_PERMISSIONS, administration: "write" } },
      ],
    ])("mints nothing for %s", async (_name, changed) => {
      const { calls, client } = fakeGitHub({ ...answers, [FIND]: () => json(200, changed) });
      const err = await failureOf(client.createSourceToken(target));
      expect(err.failure).toBe("not_approved");
      expect(called(calls)).toEqual([FIND]);
    });

    it.each([
      ["doesn't say what it can do", { [TOKENS]: () => issueToken() }],
      ["covers another repository", { [TOKENS]: () => issueToken({ repositories: [{ id: 10 }] }) }],
      [
        "can do more than read contents",
        { [TOKENS]: () => issueToken({ permissions: { contents: "write" } }) },
      ],
      [
        "reads a repository with the same name",
        { [READ]: () => json(200, { ...repository, id: 10 }) },
      ],
      ["can't find the branch", { [REF]: () => json(404, {}) }],
      [
        "gets a ref that isn't a commit",
        { [REF]: () => json(200, { object: { type: "tag", sha } }) },
      ],
    ])("revokes a token that %s", async (_name, changed) => {
      const { calls, client } = fakeGitHub({ ...answers, ...changed });
      const err = await failureOf(client.createSourceToken(target));
      expect(inspect(err, { depth: 10, showHidden: true })).not.toContain(TOKEN);
      expect(called(calls).at(-1)).toBe(REVOKE);
      expect(calls.at(-1)?.authorization).toBe(`bearer ${TOKEN}`);
    });
  });

  it("logs GitHub's deprecation notices through our logger, without the URL", async () => {
    const consoleWarn = jest.spyOn(console, "warn").mockImplementation();
    const warn = jest.spyOn(Logger.prototype, "warn").mockImplementation();
    const { client } = fakeGitHub({
      [FIND]: () => json(200, installation, { deprecation: "true", sunset: "canary" }),
    });
    await client.findInstallation("octo", "hello");
    expect(consoleWarn).not.toHaveBeenCalled();
    expect(warn.mock.calls).toEqual([["GitHub marked an API call we use as deprecated"]]);
    consoleWarn.mockRestore();
    warn.mockRestore();
  });

  it("is off without the App's settings", () => {
    const client = new GitHubAppClient({} as AppConfig, jest.fn());
    expect(client.configured).toBe(false);
  });

  it("links to the App's install page", () => {
    expect(fakeGitHub({}).client.installUrl).toBe(
      "https://github.com/apps/agent-console-test/installations/new",
    );
  });
});

describe("guardedFetch", () => {
  it.each([
    "http://api.github.com/",
    "https://api.github.com.evil.example/",
    "https://api.github.com:8443/",
    "https://uploads.github.com/",
  ])("never sends a request to %s", async (url) => {
    const fetch = jest.fn();
    await expect(guardedFetch(fetch)(url)).rejects.toThrow("outside the GitHub API");
    expect(fetch).not.toHaveBeenCalled();
  });

  describe("with a real server", () => {
    let server: Server;
    let local: Fetch;
    let reply: (res: ServerResponse) => unknown;

    beforeAll(async () => {
      server = createServer((_req, res) => reply(res));
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const { port } = server.address() as AddressInfo;
      // The guard allows only GitHub's address, so the test redirects the call underneath it.
      local = (_input, init) => globalThis.fetch(`http://127.0.0.1:${port}/`, init);
    });

    afterAll(() => {
      server.closeAllConnections();
      return new Promise((resolve) => server.close(resolve));
    });

    it("the timeout covers a body that stalls after the headers", async () => {
      reply = (res) => {
        res.writeHead(200, { "content-type": "application/json" });
        res.write('{"id":');
      };
      await expect(guardedFetch(local, 200)("https://api.github.com/")).rejects.toMatchObject({
        name: "TimeoutError",
      });
    });

    it("refuses a response over the size limit", async () => {
      reply = (res) => res.end("x".repeat(GITHUB_MAX_RESPONSE_BYTES + 1));
      await expect(guardedFetch(local)("https://api.github.com/")).rejects.toThrow("too large");
      reply = (res) => res.end("x".repeat(GITHUB_MAX_RESPONSE_BYTES));
      const response = await guardedFetch(local)("https://api.github.com/");
      expect((await response.text()).length).toBe(GITHUB_MAX_RESPONSE_BYTES);
    });
  });

  it("gives up after the timeout", async () => {
    const never: Fetch = (_input, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal?.reason as Error));
      });
    // AbortSignal.timeout doesn't keep Node alive by itself.
    const alive = setTimeout(() => undefined, 2_000);
    await expect(guardedFetch(never, 20)("https://api.github.com/")).rejects.toMatchObject({
      name: "TimeoutError",
    });
    clearTimeout(alive);
  });
});
