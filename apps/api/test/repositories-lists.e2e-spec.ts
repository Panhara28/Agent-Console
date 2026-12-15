import { randomBytes } from "node:crypto";
import type { INestApplication } from "@nestjs/common";
import request from "supertest";
import {
  type PullRequestPage,
  PullRequestPageSchema,
  type RepositoryPage,
  RepositoryPageSchema,
} from "@agent-console/shared";
import { PrismaService } from "../src/prisma/prisma.service";
import { connectRepository, fixture, from, sendWebhook } from "./github-webhooks";
import { createTestApp, signedInUser } from "./helpers";

describe("GET /repositories and /repositories/:id/pull-requests (e2e)", () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let viewer: { cookie: string };
  const get = (path: string, cookie = viewer.cookie) =>
    request(app.getHttpServer()).get(path).set("Cookie", cookie);
  const repositories = async (query: string): Promise<RepositoryPage> =>
    RepositoryPageSchema.parse((await get(`/repositories?${query}`).expect(200)).body);
  const pullRequests = async (id: string, query = ""): Promise<PullRequestPage> =>
    PullRequestPageSchema.parse(
      (await get(`/repositories/${id}/pull-requests?${query}`).expect(200)).body,
    );
  const sha = () => randomBytes(20).toString("hex");

  beforeAll(async () => {
    app = await createTestApp();
    prisma = app.get(PrismaService);
    viewer = await signedInUser(prisma, "viewer");
  });

  afterAll(() => app.close());

  it("needs a session, and any role may read", async () => {
    const { id } = await connectRepository(prisma);
    await request(app.getHttpServer()).get("/repositories").expect(401);
    await request(app.getHttpServer()).get(`/repositories/${id}/pull-requests`).expect(401);
    for (const role of ["viewer", "operator", "approver", "admin"] as const) {
      const { cookie } = await signedInUser(prisma, role);
      await get("/repositories", cookie).expect(200);
      await get(`/repositories/${id}/pull-requests`, cookie).expect(200);
    }
  });

  it("pages repositories in order and filters by status", async () => {
    const ids = [
      (await connectRepository(prisma)).id,
      (await connectRepository(prisma)).id,
      (await connectRepository(prisma, { disabled: true })).id,
    ];
    const [first = "", second = "", third = ""] = [...ids].sort();
    const page = await repositories(`cursor=${first}&limit=1`);
    expect(page.items.map((r) => r.id)).toEqual([second]);
    expect(page.nextCursor).toBe(second);
    const last = await repositories(`cursor=${second}&limit=1`);
    expect(last.items.map((r) => r.id)).toEqual([third]);
    expect(last.nextCursor).toBeNull();

    await prisma.repository.update({ where: { id: second }, data: { disabledAt: null } });
    await prisma.repository.update({ where: { id: third }, data: { disabledAt: new Date() } });
    const listed = async (status: string) =>
      (await repositories(`status=${status}&cursor=${first}`)).items.map((r) => r.id);
    expect(await listed("active")).toEqual([second]);
    expect(await listed("disabled")).toEqual([third]);
  });

  it("pages pull requests from the highest number and filters by state", async () => {
    const { id, githubRepoId } = await connectRepository(prisma);
    const states = ["open", "merged", "open", "closed"] as const;
    await prisma.pullRequest.createMany({
      data: states.map((state, i) => ({
        repositoryId: id,
        number: i + 1,
        title: `PR ${i + 1}`,
        state,
        draft: false,
        headRef: "topic",
        headSha: sha(),
        // Number 1 is from a fork, number 2 from a fork that was deleted.
        headRepoGithubId: [githubRepoId + 1, null, githubRepoId, githubRepoId][i],
        baseRef: "main",
        githubUpdatedAt: new Date("2026-12-15T10:00:00Z"),
      })),
    });
    const first = await pullRequests(id, "limit=3");
    expect(first.items.map((p) => [p.number, p.fromFork])).toEqual([
      [4, false],
      [3, false],
      [2, true],
    ]);
    expect(first.nextCursor).toBe(2);
    const rest = await pullRequests(id, "limit=3&cursor=2");
    expect(rest.items.map((p) => [p.number, p.fromFork])).toEqual([[1, true]]);
    expect(rest.nextCursor).toBeNull();
    expect((await pullRequests(id, "state=open")).items.map((p) => p.number)).toEqual([3, 1]);
  });

  it("shows the CI status of the head commit, from the webhooks themselves", async () => {
    const repository = await connectRepository(prisma);
    const head = sha();
    const opened = from(repository, fixture("pull_request.opened"));
    opened.pull_request.head.sha = head;
    await sendWebhook(app, "pull_request", opened).expect(200);
    const status = async () => (await pullRequests(repository.id)).items[0]?.ciStatus;
    expect(await status()).toBe("none");

    const run = async (name: string, over: object) => {
      const payload = from(repository, fixture(name));
      Object.assign(payload.workflow_run, { head_sha: head, ...over });
      expect((await sendWebhook(app, "workflow_run", payload).expect(200)).body).toEqual({
        status: "processed",
      });
    };
    await run("workflow_run.requested", { id: 501, workflow_id: 7, event: "push" });
    expect(await status()).toBe("pending");
    const done = { workflow_id: 7, event: "push", updated_at: "2030-01-01T00:00:00Z" };
    await run("workflow_run.completed", { ...done, id: 501, conclusion: "failure" });
    expect(await status()).toBe("failure");
    await run("workflow_run.completed", { ...done, id: 502, conclusion: "success" });
    expect(await status()).toBe("success");

    // The same commit in another repository has its own checks.
    const other = await connectRepository(prisma);
    const copy = from(other, fixture("pull_request.opened"));
    copy.pull_request.head.sha = head;
    await sendWebhook(app, "pull_request", copy).expect(200);
    expect((await pullRequests(other.id)).items[0]?.ciStatus).toBe("none");
  });

  it("counts the newest run of each workflow, app and trigger", async () => {
    const { id, githubRepoId } = await connectRepository(prisma);
    const base = {
      repositoryId: id,
      source: "workflow_run" as const,
      producerId: 1,
      event: "push" as string | null,
      name: "ci",
      status: "completed",
      githubUpdatedAt: new Date("2026-12-15T10:00:00Z"),
    };
    const old = { ...base, externalId: 9, conclusion: "failure" };
    const fresh = { ...base, externalId: 10, conclusion: "success" };
    const suite = { ...base, source: "check_suite" as const, event: null };
    const cases = [
      { expected: "success", checks: [old, fresh] },
      {
        expected: "failure",
        checks: [
          { ...old, externalId: 11 },
          { ...fresh, externalId: 8 },
        ],
      },
      { expected: "failure", checks: [old, { ...fresh, event: "pull_request" }] },
      { expected: "failure", checks: [old, { ...fresh, producerId: 2 }] },
      { expected: "failure", checks: [old, { ...suite, externalId: 10, conclusion: "success" }] },
      {
        expected: "success",
        checks: [
          { ...suite, externalId: 12, conclusion: "failure" },
          { ...suite, externalId: 13, conclusion: "success" },
        ],
      },
      { expected: "none", checks: [] },
    ];
    let offset = 0;
    for (const [i, { checks }] of cases.entries()) {
      const headSha = sha();
      await prisma.pullRequest.create({
        data: {
          repositoryId: id,
          number: i + 1,
          title: "x",
          state: "open",
          draft: false,
          headRef: "topic",
          headSha,
          headRepoGithubId: githubRepoId,
          baseRef: "main",
          githubUpdatedAt: base.githubUpdatedAt,
        },
      });
      await prisma.ciCheck.createMany({
        data: checks.map((c) => ({ ...c, headSha, externalId: c.externalId + offset })),
      });
      offset += 100;
    }
    const { items } = await pullRequests(id);
    expect(items.reverse().map((p) => p.ciStatus)).toEqual(cases.map((c) => c.expected));
  });

  it("never returns GitHub's ids", async () => {
    const { id, githubRepoId, installationId } = await connectRepository(prisma);
    const list = await get("/repositories?limit=100").expect(200);
    const prs = await get(`/repositories/${id}/pull-requests`).expect(200);
    for (const text of [list.text, prs.text]) {
      expect(text).not.toContain(String(githubRepoId));
      expect(text).not.toContain(String(installationId));
    }
  });

  it("answers 404 for an unknown repository and 400 for bad input", async () => {
    await get("/repositories/0193b6a0-7c1e-7d2a-9f3b-1a2b3c4d5e6f/pull-requests").expect(404);
    for (const path of [
      "/repositories?limit=101",
      "/repositories?owner=x",
      "/repositories/123/pull-requests",
      "/repositories/0193b6a0-7c1e-7d2a-9f3b-1a2b3c4d5e6f/pull-requests?state=draft",
    ]) {
      await get(path).expect(400);
    }
  });
});
