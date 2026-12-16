import type { INestApplication } from "@nestjs/common";
import { GitHubAppNotInstalledErrorSchema, RepositorySummarySchema } from "@agent-console/shared";
import { PrismaService } from "../src/prisma/prisma.service";
import { FakeGitHub, type FakeRepository, json } from "./fake-github";
import { fixture, from, sendWebhook } from "./github-webhooks";
import { createTestApp, postJson, signedInUser } from "./helpers";

describe("POST /repositories and /repositories/:id/disable (e2e)", () => {
  const github = new FakeGitHub();
  let app: INestApplication;
  let prisma: PrismaService;
  let admin: { userId: string; cookie: string };

  const connect = (repository: { owner: string; name: string }, cookie = admin.cookie) =>
    postJson(app, "/repositories", { owner: repository.owner, name: repository.name }, cookie);
  const disable = (id: string, cookie = admin.cookie) =>
    postJson(app, `/repositories/${id}/disable`, {}, cookie);
  const stored = (repository: FakeRepository) =>
    prisma.repository.findUnique({ where: { githubRepoId: repository.id } });
  const audits = (targetId: string, action: string) =>
    prisma.auditLog.findMany({
      where: { targetId, action },
      orderBy: { id: "asc" },
      select: { actorType: true, actorId: true, metadata: true },
    });

  beforeAll(async () => {
    app = await createTestApp([], { githubFetch: github.fetch });
    prisma = app.get(PrismaService);
    admin = await signedInUser(prisma, "admin");
  });

  beforeEach(() => {
    github.calls.length = 0;
    github.intercept = undefined;
  });

  afterAll(() => app.close());

  it("is admin only, and asks GitHub nothing for anyone else", async () => {
    const repository = github.add();
    const { id } = (await connect(github.add()).expect(200)).body as { id: string };
    github.calls.length = 0;
    await postJson(app, "/repositories", { owner: "octo", name: "x" }).expect(401);
    await postJson(app, `/repositories/${id}/disable`).expect(401);
    for (const role of ["viewer", "operator", "approver"] as const) {
      const { cookie } = await signedInUser(prisma, role);
      await connect(repository, cookie).expect(403);
      await disable(id, cookie).expect(403);
    }
    expect(github.calls).toEqual([]);
    expect(await stored(repository)).toBeNull();
    expect((await prisma.repository.findUnique({ where: { id } }))?.disabledAt).toBeNull();
  });

  it("stores what GitHub says, not what the caller typed, and audits it", async () => {
    const repository = github.add();
    const res = await connect({
      owner: repository.owner.toLowerCase(),
      name: repository.name.toUpperCase(),
    }).expect(200);
    const summary = RepositorySummarySchema.parse(res.body);
    expect(summary).toMatchObject({
      owner: repository.owner,
      name: repository.name,
      defaultBranch: "main",
      disabledAt: null,
    });
    expect(await stored(repository)).toMatchObject({
      id: summary.id,
      installationId: BigInt(repository.installation?.id ?? 0),
    });
    expect(await audits(summary.id, "repository.connected")).toEqual([
      {
        actorType: "user",
        actorId: admin.userId,
        metadata: {
          owner: repository.owner,
          name: repository.name,
          githubRepoId: repository.id,
          installationId: repository.installation?.id,
          previously: "new",
        },
      },
    ]);
  });

  it("connecting again changes nothing and writes no audit row", async () => {
    const repository = github.add();
    const first = await connect(repository).expect(200);
    const again = await connect(repository).expect(200);
    expect(again.body).toEqual(first.body);
    const { id } = first.body as { id: string };
    expect(await audits(id, "repository.connected")).toHaveLength(1);
  });

  it("follows a rename and a new installation on the same row", async () => {
    const repository = github.add();
    const { id } = (await connect(repository).expect(200)).body as { id: string };
    const renamed = github.add({ id: repository.id, defaultBranch: "trunk" });
    const res = await connect(renamed).expect(200);
    expect(res.body).toMatchObject({ id, name: renamed.name, defaultBranch: "trunk" });
    expect((await stored(renamed))?.installationId).toBe(BigInt(renamed.installation?.id ?? 0));
    const rows = await audits(id, "repository.connected");
    expect(rows.at(-1)?.metadata).toMatchObject({ previously: "connected" });
  });

  it("two admins connecting at once create one row and one audit row", async () => {
    const repository = github.add();
    const other = await signedInUser(prisma, "admin");
    const results = await Promise.all([
      connect(repository),
      connect(repository, other.cookie),
      connect(repository),
      connect(repository, other.cookie),
    ]);
    expect(results.map((r) => r.status)).toEqual([200, 200, 200, 200]);
    const ids = new Set(results.map((r) => (r.body as { id: string }).id));
    expect(ids.size).toBe(1);
    expect(await audits([...ids][0] ?? "", "repository.connected")).toHaveLength(1);
  });

  it("answers 404 with the install link when the App isn't installed", async () => {
    const repository = github.add({ installation: null });
    const res = await connect(repository).expect(404);
    expect(GitHubAppNotInstalledErrorSchema.parse(res.body).installUrl).toBe(
      "https://github.com/apps/agent-console-e2e/installations/new",
    );
    expect(await stored(repository)).toBeNull();
  });

  it("refuses the old name of a renamed repository and says it may have been renamed", async () => {
    const repository = github.add();
    const { id } = (await connect(repository).expect(200)).body as { id: string };
    const renamed = github.rename(repository, `${repository.name}-renamed`);
    const res = await connect(repository).expect(404);
    expect(GitHubAppNotInstalledErrorSchema.parse(res.body).message).toContain("renamed, moved");
    expect(await stored(repository)).toMatchObject({ id, name: repository.name });
    const again = await connect(renamed).expect(200);
    expect(again.body).toMatchObject({ id, name: renamed.name });
  });

  it("refuses a redirect instead of following it", async () => {
    const repository = github.add();
    github.intercept = () =>
      json(301, {}, { location: `https://api.github.com/repositories/${repository.id}` });
    const res = await connect(repository).expect(404);
    expect((res.body as { message: string }).message).toContain("renamed or moved");
    expect(github.calls).toHaveLength(1);
    expect(await stored(repository)).toBeNull();
  });

  it.each<[string, (i: NonNullable<FakeRepository["installation"]>) => void, string]>([
    [
      "an extra permission",
      (i) => (i.permissions.administration = "read"),
      "administration (read)",
    ],
    ["a higher level", (i) => (i.permissions.actions = "write"), "actions must be read"],
    ["too few permissions", (i) => (i.permissions.contents = "read"), "contents must be write"],
    ["a missing event", (i) => i.events.splice(0, 1), "event check_suite"],
    ["a suspended installation", (i) => (i.suspended_at = "2026-01-01T00:00:00Z"), "suspended"],
  ])("answers 409 for %s, before asking for any token", async (_name, change, message) => {
    const repository = github.add();
    if (repository.installation) change(repository.installation);
    const res = await connect(repository).expect(409);
    expect((res.body as { message: string }).message).toContain(message);
    expect(github.calls).toHaveLength(1);
    expect(await stored(repository)).toBeNull();
  });

  it.each([401, 403, 429, 500])(
    "answers 502 when GitHub says %d, without details",
    async (status) => {
      const repository = github.add();
      github.intercept = () => json(status, { message: "github-detail" });
      const res = await connect(repository).expect(502);
      expect(JSON.stringify(res.body)).not.toContain("github-detail");
      expect(github.calls).toHaveLength(1);
      expect(await stored(repository)).toBeNull();
    },
  );

  it.each([
    {},
    { owner: "octo" },
    { owner: "octo", name: ".." },
    { owner: "octo/x", name: "y" },
    { owner: "octo", name: "x", installationId: 1 },
  ])("answers 400 for %j without calling GitHub", async (body) => {
    await postJson(app, "/repositories", body, admin.cookie).expect(400);
    expect(github.calls).toEqual([]);
  });

  it("stores nothing if the admin is demoted during the GitHub calls", async () => {
    const repository = github.add();
    const actor = await signedInUser(prisma, "admin");
    github.intercept = async (call) => {
      if (call.endsWith("/installation")) {
        await prisma.user.update({ where: { id: actor.userId }, data: { role: "viewer" } });
      }
      return undefined;
    };
    await connect(repository, actor.cookie).expect(403);
    expect(github.calls).toHaveLength(3);
    expect(await stored(repository)).toBeNull();
  });

  it("doesn't undo a disable that happened during the GitHub calls", async () => {
    const repository = github.add();
    const { id } = (await connect(repository).expect(200)).body as { id: string };
    github.intercept = async (call) => {
      if (call.endsWith("/installation")) await disable(id).expect(200);
      return undefined;
    };
    const res = await connect(repository).expect(409);
    expect((res.body as { message: string }).message).toContain("changed");
    expect((await stored(repository))?.disabledAt).not.toBeNull();
    expect(await audits(id, "repository.connected")).toHaveLength(1);

    github.intercept = undefined;
    expect((await connect(repository).expect(200)).body).toMatchObject({ id, disabledAt: null });
  });

  it("stores nothing when GitHub answers for another repository than the token covers", async () => {
    const repository = github.add();
    const impostor = { id: repository.id + 1, default_branch: "main" };
    for (const body of [
      { ...impostor, name: repository.name, owner: { login: repository.owner } },
      { ...impostor, id: repository.id, name: "other", owner: { login: repository.owner } },
      { ...impostor, id: repository.id, name: repository.name, owner: { login: "other" } },
    ]) {
      github.intercept = (call) =>
        call === `GET /repos/${repository.owner}/${repository.name}` ? json(200, body) : undefined;
      await connect(repository).expect(502);
    }
    expect(await stored(repository)).toBeNull();
    expect(await prisma.repository.count({ where: { githubRepoId: impostor.id } })).toBe(0);
  });

  it("disable stops webhooks, keeps the data, and connecting again resumes", async () => {
    const repository = github.add();
    const { id } = (await connect(repository).expect(200)).body as { id: string };
    const source = {
      id,
      githubRepoId: repository.id,
      installationId: repository.installation?.id ?? 0,
    };
    const opened = () =>
      sendWebhook(app, "pull_request", from(source, fixture("pull_request.opened")));
    const closed = () =>
      sendWebhook(app, "pull_request", from(source, fixture("pull_request.closed")));
    expect((await opened().expect(200)).body).toEqual({ status: "processed" });

    const res = await disable(id).expect(200);
    expect(RepositorySummarySchema.parse(res.body).disabledAt).not.toBeNull();
    expect((await closed().expect(200)).body).toEqual({ status: "ignored" });
    expect(await prisma.pullRequest.count({ where: { repositoryId: id, state: "open" } })).toBe(1);

    // Again: same answer, no second audit row.
    expect((await disable(id).expect(200)).body).toEqual(res.body);
    expect(await audits(id, "repository.disabled")).toEqual([
      {
        actorType: "user",
        actorId: admin.userId,
        metadata: { owner: repository.owner, name: repository.name },
      },
    ]);

    expect((await connect(repository).expect(200)).body).toMatchObject({ id, disabledAt: null });
    const rows = await audits(id, "repository.connected");
    expect(rows.at(-1)?.metadata).toMatchObject({ previously: "disabled" });
    expect((await closed().expect(200)).body).toEqual({ status: "processed" });
  });

  it("disable answers 404 for an unknown id and 400 for a malformed one", async () => {
    await disable("0193b6a0-7c1e-7d2a-9f3b-1a2b3c4d5e6f").expect(404);
    await disable("123").expect(400);
  });

  it("answers 503 when the App isn't configured", async () => {
    const keys = ["GITHUB_APP_ID", "GITHUB_APP_SLUG", "GITHUB_APP_PRIVATE_KEY_BASE64"] as const;
    const saved = keys.map((key) => process.env[key]);
    for (const key of keys) process.env[key] = "";
    let off: INestApplication | undefined;
    try {
      off = await createTestApp([], { githubFetch: github.fetch });
      await postJson(off, "/repositories", { owner: "octo", name: "x" }, admin.cookie).expect(503);
      expect(github.calls).toEqual([]);
    } finally {
      keys.forEach((key, i) => (process.env[key] = saved[i]));
      await off?.close();
    }
  });
});
