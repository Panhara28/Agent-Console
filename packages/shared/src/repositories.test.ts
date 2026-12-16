import {
  ConnectRepositoryRequestSchema,
  GitHubAppNotInstalledErrorSchema,
  PullRequestListQuerySchema,
  RepositoryIdParamSchema,
  RepositoryListQuerySchema,
  RepositorySummarySchema,
} from "./repositories";

const id = "0193b6a0-7c1e-7d2a-9f3b-1a2b3c4d5e6f";

describe("ConnectRepositoryRequestSchema", () => {
  it.each([
    { owner: "octo-org", name: "Hello-World" },
    { owner: "user_shortcode", name: ".github" },
    { owner: "a", name: "a..b_c-1" },
  ])("accepts %j", (body) => {
    expect(ConnectRepositoryRequestSchema.parse(body)).toEqual(body);
  });

  it.each([
    {},
    { owner: "octo" },
    { owner: "", name: "x" },
    { owner: "-octo", name: "x" },
    { owner: "octo/../admin", name: "x" },
    { owner: "octo%2f", name: "x" },
    { owner: "octo", name: "." },
    { owner: "octo", name: ".." },
    { owner: "octo", name: "a/b" },
    { owner: "octo", name: "a?b" },
    { owner: "octo", name: "a\n" },
    { owner: "octo", name: "x".repeat(101) },
    { owner: "octo", name: "x", installationId: 1 },
  ])("rejects %j", (body) => {
    expect(ConnectRepositoryRequestSchema.safeParse(body).success).toBe(false);
  });
});

describe("GitHubAppNotInstalledErrorSchema", () => {
  const error = {
    statusCode: 404,
    error: "Not Found",
    message: "x",
    code: "github_app_not_installed",
    installUrl: "https://github.com/apps/agent-console/installations/new",
  };

  it("accepts only a github.com https link", () => {
    expect(GitHubAppNotInstalledErrorSchema.parse(error)).toEqual(error);
    for (const installUrl of [
      "https://github.com.evil.example/apps/x",
      "http://github.com/apps/x",
      "javascript:alert(1)",
    ]) {
      expect(GitHubAppNotInstalledErrorSchema.safeParse({ ...error, installUrl }).success).toBe(
        false,
      );
    }
  });
});

describe("repository and pull request queries", () => {
  it("defaults the limit and coerces query strings", () => {
    expect(RepositoryListQuerySchema.parse({})).toEqual({ limit: 50 });
    expect(PullRequestListQuerySchema.parse({ cursor: "7", limit: "2", state: "open" })).toEqual({
      cursor: 7,
      limit: 2,
      state: "open",
    });
  });

  it.each([
    { limit: "0" },
    { limit: "101" },
    { cursor: "7" },
    { status: "deleted" },
    { owner: "x" },
  ])("repository list rejects %j", (query) => {
    expect(RepositoryListQuerySchema.safeParse(query).success).toBe(false);
  });

  it.each([
    { cursor: "0" },
    { cursor: "2147483648" },
    { cursor: id },
    { state: "draft" },
    { x: "1" },
  ])("pull request list rejects %j", (query) => {
    expect(PullRequestListQuerySchema.safeParse(query).success).toBe(false);
  });

  it("takes our uuid, not GitHub's numeric id", () => {
    expect(RepositoryIdParamSchema.parse(id)).toBe(id);
    expect(RepositoryIdParamSchema.safeParse("186853002").success).toBe(false);
  });
});

it("a repository summary can't carry the installation id", () => {
  const summary = {
    id,
    owner: "octo",
    name: "x",
    defaultBranch: "main",
    disabledAt: null,
    createdAt: "2026-12-15T00:00:00.000Z",
  };
  expect(RepositorySummarySchema.parse(summary)).toEqual(summary);
  expect(RepositorySummarySchema.safeParse({ ...summary, installationId: 1 }).success).toBe(false);
});
