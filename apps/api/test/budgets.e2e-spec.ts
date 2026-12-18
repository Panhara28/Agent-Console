import { randomUUID } from "node:crypto";
import type { INestApplication } from "@nestjs/common";
import type Redis from "ioredis";
import { spentToday } from "../src/jobs/budgets";
import { type DailyBudgets, DEFAULT_DAILY_BUDGETS } from "../src/jobs/job-policy";
import { PrismaService } from "../src/prisma/prisma.service";
import { FakeGitHub } from "./fake-github";
import {
  asWorker,
  clearRedisPrefix,
  createTestApp,
  jobQueueNameOf,
  signedInUser,
  testRedis,
} from "./helpers";
import { requestReview, startedJob, storedRepository, usage } from "./jobs";

// Every spec shares the database, so the total budget is set from what is already spent there.
// The per-repository budget is the real one: each test uses new repositories.
describe("daily budgets (e2e)", () => {
  const github = new FakeGitHub();
  const budgets: DailyBudgets = { ...DEFAULT_DAILY_BUDGETS, totalUsd: 1_000_000 };
  let app: INestApplication;
  let prisma: PrismaService;
  let redis: Redis;

  beforeAll(async () => {
    app = await createTestApp([], { githubFetch: github.fetch, budgets });
    prisma = app.get(PrismaService);
    redis = testRedis();
  });
  afterEach(() => {
    budgets.totalUsd = 1_000_000;
  });
  afterAll(async () => {
    await clearRedisPrefix(redis, `bull:${jobQueueNameOf(app)}:`);
    await redis.quit();
    await app.close();
  });

  const newRepository = async () => (await storedRepository(app, github)).dbId;
  const operator = () => signedInUser(prisma, "operator");
  const spentInTotal = async () => (await spentToday(prisma, randomUUID(), new Date())).total;
  const DAY = 24 * 3600_000;

  /** An ended job of a repository, as if it ran. */
  async function endedJob(
    repositoryId: string,
    over: { costUsd?: number; costFinal?: boolean; started?: boolean; finishedAt?: Date } = {},
  ) {
    const { userId } = await operator();
    const finishedAt = over.finishedAt ?? new Date();
    const { id: runId } = await prisma.run.create({
      data: {
        repositoryId,
        startedById: userId,
        type: "security_review",
        stage: "security_review",
        status: "succeeded",
        finishedAt,
      },
      select: { id: true },
    });
    await prisma.job.create({
      data: {
        runId,
        type: "security_review",
        status: "succeeded",
        maxTurns: 60,
        maxCostUsd: 5,
        timeLimitSeconds: 1800,
        costUsd: over.costUsd ?? 0,
        costFinal: over.costFinal ?? true,
        startedAt: over.started === false ? null : new Date(finishedAt.getTime() - 60_000),
        finishedAt,
      },
      select: { id: true },
    });
  }

  it("refuses a review that would take a repository over its daily budget", async () => {
    const fits = await newRepository();
    await endedJob(fits, { costUsd: 20 });
    await endedJob(fits, { costUsd: 5 });
    // $25 spent, and the new review's own $5 cap: exactly $30.
    await requestReview(app, fits, (await operator()).cookie).expect(202);

    const over = await newRepository();
    await endedJob(over, { costUsd: 25.01 });
    const res = await requestReview(app, over, (await operator()).cookie).expect(429);
    expect(res.body).toMatchObject({ code: "review_limit_reached" });
    expect((res.body as { message: string }).message).toContain("repository's daily budget");
    expect(await prisma.run.count({ where: { repositoryId: over, status: "queued" } })).toBe(0);
  });

  it("counts a started job without a final cost as its whole cap", async () => {
    const repositoryId = await newRepository();
    for (let i = 0; i < 6; i++) await endedJob(repositoryId, { costUsd: 0.01, costFinal: false });
    await requestReview(app, repositoryId, (await operator()).cookie).expect(429);
    await prisma.job.updateMany({ where: { run: { repositoryId } }, data: { costFinal: true } });
    await requestReview(app, repositoryId, (await operator()).cookie).expect(202);
  });

  it("counts nothing for a job that never started, or one that ended yesterday", async () => {
    const repositoryId = await newRepository();
    for (let i = 0; i < 7; i++) await endedJob(repositoryId, { costUsd: 5, started: false });
    const yesterday = new Date(Date.now() - DAY);
    yesterday.setUTCHours(12);
    for (let i = 0; i < 7; i++) await endedJob(repositoryId, { costUsd: 5, finishedAt: yesterday });
    await requestReview(app, repositoryId, (await operator()).cookie).expect(202);
  });

  it("counts every queued review in the total, across repositories", async () => {
    budgets.totalUsd = (await spentInTotal()) + 10;
    const { cookie } = await operator();
    await requestReview(app, await newRepository(), cookie).expect(202);
    await requestReview(app, await newRepository(), cookie).expect(202);
    const res = await requestReview(app, await newRepository(), (await operator()).cookie).expect(
      429,
    );
    expect((res.body as { message: string }).message).toContain("for all repositories");
  });

  it("lets only one of two repositories take the last $5 of the total", async () => {
    budgets.totalUsd = (await spentInTotal()) + 5;
    const [a, b] = await Promise.all([newRepository(), newRepository()]);
    const [first, second] = await Promise.all([operator(), operator()]);
    const results = await Promise.all([
      requestReview(app, a, first.cookie),
      requestReview(app, b, second.cookie),
    ]);
    expect(results.map((res) => res.status).sort()).toEqual([202, 429]);
    expect(await prisma.run.count({ where: { repositoryId: { in: [a, b] } } })).toBe(1);
  });

  it("stores whether the worker's reported cost is final", async () => {
    const job = await startedJob(app, github);
    await asWorker(app, `/internal/jobs/${job.jobId}/events`, {
      leaseId: job.leaseId,
      events: [
        {
          seq: 1,
          type: "job_finished",
          payload: {
            outcome: "failed",
            reason: "agent_error",
            usage: { ...usage, costFinal: true },
          },
        },
      ],
    }).expect(200);
    expect(
      await prisma.job.findUniqueOrThrow({ where: { id: job.jobId }, select: { costFinal: true } }),
    ).toEqual({ costFinal: true });
  });
});
