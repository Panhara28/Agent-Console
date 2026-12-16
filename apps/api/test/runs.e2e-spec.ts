import { randomUUID } from "node:crypto";
import type { INestApplication } from "@nestjs/common";
import { FindingPageSchema, RunPageSchema, RunSchema } from "@agent-console/shared";
import type Redis from "ioredis";
import request from "supertest";
import { MAX_ACTIVE_REVIEWS_PER_USER, MAX_REVIEWS_PER_USER_PER_HOUR } from "../src/jobs/job-policy";
import { PrismaService } from "../src/prisma/prisma.service";
import { FakeGitHub } from "./fake-github";
import {
  asWorker,
  clearRedisPrefix,
  createTestApp,
  jobQueueNameOf,
  postJson,
  signedInUser,
  testConfig,
  testRedis,
} from "./helpers";
import { finding, requestReview, startedJob, storedRepository, succeeded } from "./jobs";

describe("security reviews and runs (e2e)", () => {
  const github = new FakeGitHub();
  let app: INestApplication;
  let prisma: PrismaService;
  let redis: Redis;

  const newRepository = async () => (await storedRepository(app, github)).dbId;
  const operator = () => signedInUser(prisma, "operator");
  const get = (path: string, cookie: string) =>
    request(app.getHttpServer()).get(path).set("Cookie", cookie);
  const runsOf = (repositoryId: string) => prisma.run.count({ where: { repositoryId } });

  beforeAll(async () => {
    app = await createTestApp([], { githubFetch: github.fetch });
    prisma = app.get(PrismaService);
    redis = testRedis();
  });

  afterAll(async () => {
    await clearRedisPrefix(redis, `bull:${jobQueueNameOf(app)}:`);
    await redis.quit();
    await app.close();
  });

  it("queues a review: 202, a run, a job, an audit row and only the job id in Redis", async () => {
    const repositoryId = await newRepository();
    const { cookie, userId } = await operator();
    const res = await requestReview(app, repositoryId, cookie).expect(202);
    const run = RunSchema.parse(res.body);
    expect(run).toMatchObject({
      repositoryId,
      startedById: userId,
      status: "queued",
      stage: "security_review",
      commitSha: null,
    });
    const job = await prisma.job.findFirstOrThrow({ where: { runId: run.id } });
    expect(job).toMatchObject({ status: "queued", leaseId: null, lastSeq: 0 });
    expect(job.enqueuedAt).not.toBeNull();
    const queued = await redis.hgetall(`bull:${jobQueueNameOf(app)}:${job.id}`);
    expect(JSON.parse(queued.data ?? "")).toEqual({ jobId: job.id });
    const audits = await prisma.auditLog.findMany({
      where: { targetId: run.id },
      select: { action: true, actorId: true },
    });
    expect(audits).toEqual([{ action: "run.requested", actorId: userId }]);
  });

  it("an id in uppercase works like the stored one", async () => {
    const repositoryId = await newRepository();
    const { cookie } = await operator();
    const res = await requestReview(app, repositoryId.toUpperCase(), cookie).expect(202);
    expect(RunSchema.parse(res.body).repositoryId).toBe(repositoryId);
    const job = await prisma.job.findFirstOrThrow({ where: { run: { repositoryId } } });
    await asWorker(app, `/internal/jobs/${job.id.toUpperCase()}/start`).expect(200);
  });

  it("needs a session, an operator role, an idempotency key and an empty body", async () => {
    const repositoryId = await newRepository();
    await requestReview(app, repositoryId).expect(401);
    const viewer = await signedInUser(prisma, "viewer");
    await requestReview(app, repositoryId, viewer.cookie).expect(403);
    const { cookie } = await operator();
    const path = `/repositories/${repositoryId}/security-reviews`;
    await postJson(app, path, {}, cookie).expect(400);
    await postJson(app, path, { maxTurns: 999 }, cookie)
      .set("Idempotency-Key", randomUUID())
      .expect(400);
    expect(await runsOf(repositoryId)).toBe(0);
  });

  it("answers 404 for an unknown repository and 409 for a disabled one", async () => {
    const { cookie } = await operator();
    await requestReview(app, randomUUID(), cookie).expect(404);
    const repositoryId = await newRepository();
    await prisma.repository.update({
      where: { id: repositoryId },
      data: { disabledAt: new Date() },
    });
    await requestReview(app, repositoryId, cookie).expect(409);
    expect(await runsOf(repositoryId)).toBe(0);
  });

  it("the same key again answers the same run, at once or later", async () => {
    const repositoryId = await newRepository();
    const { cookie } = await operator();
    const key = randomUUID();
    const both = await Promise.all([
      requestReview(app, repositoryId, cookie, key),
      requestReview(app, repositoryId, cookie, key),
    ]);
    expect(both.map((res) => res.status)).toEqual([202, 202]);
    const later = await requestReview(app, repositoryId, cookie, key).expect(202);
    expect([both[1]?.body, later.body]).toEqual([both[0]?.body, both[0]?.body]);
    expect(await runsOf(repositoryId)).toBe(1);
  });

  it("allows one active review per repository, also when users race for it", async () => {
    const repositoryId = await newRepository();
    const users = await Promise.all([operator(), operator(), operator()]);
    const results = await Promise.all(
      users.map(({ cookie }) => requestReview(app, repositoryId, cookie)),
    );
    expect(results.map((res) => res.status).sort()).toEqual([202, 409, 409]);
    const refused = results.find((res) => res.status === 409);
    expect(refused?.body).toMatchObject({ code: "review_already_active" });
    expect(await runsOf(repositoryId)).toBe(1);
  });

  it("limits one user's active reviews, also when their requests race", async () => {
    const { cookie, userId } = await operator();
    const repositories = [];
    for (let i = 0; i < MAX_ACTIVE_REVIEWS_PER_USER + 2; i++) {
      repositories.push(await newRepository());
    }
    const results = await Promise.all(repositories.map((id) => requestReview(app, id, cookie)));
    const statuses = results.map((res) => res.status).sort();
    expect(statuses).toEqual([...Array(MAX_ACTIVE_REVIEWS_PER_USER).fill(202), 429, 429]);
    expect(await prisma.run.count({ where: { startedById: userId } })).toBe(
      MAX_ACTIVE_REVIEWS_PER_USER,
    );
    expect(results.find((res) => res.status === 429)?.body).toMatchObject({
      code: "review_limit_reached",
    });
  });

  it("limits how many reviews a user starts in an hour, finished ones included", async () => {
    const { cookie, userId } = await operator();
    const repositoryId = await newRepository();
    const past = (createdAt: Date) => ({
      repositoryId,
      startedById: userId,
      type: "security_review" as const,
      stage: "security_review" as const,
      status: "succeeded" as const,
      createdAt,
    });
    await prisma.run.createMany({
      data: Array.from({ length: MAX_REVIEWS_PER_USER_PER_HOUR }, () => past(new Date())),
    });
    await requestReview(app, repositoryId, cookie).expect(429);
    await prisma.run.updateMany({
      where: { startedById: userId },
      data: { createdAt: new Date(Date.now() - 3_700_000) },
    });
    await requestReview(app, repositoryId, cookie).expect(202);
  });

  it("a user disabled while a duplicate request waits gets nothing more", async () => {
    const repositoryId = await newRepository();
    const { cookie, userId } = await operator();
    const key = randomUUID();
    const holder = new PrismaService(testConfig().DATABASE_URL);
    let waiting: Promise<request.Response[]> | undefined;
    try {
      await holder.$transaction(async (tx) => {
        await tx.user.update({ where: { id: userId }, data: { disabledAt: new Date() } });
        // Both passed the access guard, and now wait for the user's row.
        waiting = Promise.all([
          requestReview(app, repositoryId, cookie, key),
          requestReview(app, repositoryId, cookie, key),
        ]);
        await new Promise((resolve) => setTimeout(resolve, 700));
      });
      const results = await waiting;
      expect(results?.map((res) => res.status)).toEqual([403, 403]);
      expect(await runsOf(repositoryId)).toBe(0);
    } finally {
      await holder.$disconnect();
    }
  });

  it("lists and reads runs and findings, for every signed-in user", async () => {
    const { run, jobId, leaseId } = await startedJob(app, github);
    const events = [finding(1), finding(2, { severity: "low", line: 99 }), succeeded(3)];
    await asWorker(app, `/internal/jobs/${jobId}/events`, { leaseId, events }).expect(200);
    const { cookie } = await signedInUser(prisma, "viewer");

    const read = RunSchema.parse((await get(`/runs/${run.id}`, cookie).expect(200)).body);
    expect(read).toMatchObject({ status: "succeeded", costUsd: 0.1234, failureReason: null });
    const list = await get(`/runs?repositoryId=${run.repositoryId}&status=succeeded`, cookie);
    expect(RunPageSchema.parse(list.body).items).toEqual([read]);

    const first = FindingPageSchema.parse(
      (await get(`/runs/${run.id}/findings?limit=1`, cookie).expect(200)).body,
    );
    const second = FindingPageSchema.parse(
      (await get(`/runs/${run.id}/findings?limit=1&cursor=${first.nextCursor}`, cookie)).body,
    );
    expect(second.nextCursor).toBeNull();
    expect([...first.items, ...second.items].map((row) => row.line).sort()).toEqual([7, 99]);
    const low = await get(`/runs/${run.id}/findings?severity=low`, cookie);
    expect(FindingPageSchema.parse(low.body).items).toHaveLength(1);

    await get(`/runs/${randomUUID()}`, cookie).expect(404);
    await get(`/runs/${randomUUID()}/findings`, cookie).expect(404);
    await request(app.getHttpServer()).get("/runs").expect(401);
  });
});
