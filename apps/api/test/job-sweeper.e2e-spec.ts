import { randomUUID } from "node:crypto";
import type { INestApplication } from "@nestjs/common";
import { JobQueuePayloadSchema } from "@agent-console/shared";
import { Worker } from "bullmq";
import type Redis from "ioredis";
import { JobQueueService } from "../src/jobs/job-queue.service";
import { JOB_LOG_RETENTION_MS, REQUEUE_AFTER_MS, START_DEADLINE_MS } from "../src/jobs/job-policy";
import { JobSweeper, PRUNE_BATCH } from "../src/jobs/job-sweeper.service";
import { PrismaService } from "../src/prisma/prisma.service";
import { createRedisClient } from "../src/redis/redis.module";
import { FakeGitHub } from "./fake-github";
import {
  asWorker,
  clearRedisPrefix,
  createTestApp,
  jobQueueNameOf,
  signedInUser,
  testConfig,
  testRedis,
} from "./helpers";
import { finding, log, queuedJob, requestReview, startedJob, succeeded, usage } from "./jobs";

describe("job queue and sweeper (e2e)", () => {
  const github = new FakeGitHub();
  let app: INestApplication;
  let prisma: PrismaService;
  let sweeper: JobSweeper;
  let redis: Redis;

  const jobRow = (id: string) => prisma.job.findUniqueOrThrow({ where: { id } });
  const queuedInRedis = (id: string) => redis.exists(`bull:${jobQueueNameOf(app)}:${id}`);
  const clearQueue = () => clearRedisPrefix(redis, `bull:${jobQueueNameOf(app)}:`);

  beforeAll(async () => {
    app = await createTestApp([], { githubFetch: github.fetch });
    prisma = app.get(PrismaService);
    sweeper = app.get(JobSweeper);
    redis = testRedis();
  });

  beforeEach(async () => {
    // Leftovers of other test files would fill the sweeper's batches.
    await prisma.job.updateMany({
      where: { status: { in: ["queued", "running"] } },
      data: { status: "failed" },
    });
    await clearQueue();
  });

  afterEach(() => jest.restoreAllMocks());

  afterAll(async () => {
    await clearQueue();
    await redis.quit();
    await app.close();
  });

  it("a review still answers 202 when Redis fails, and the sweeper queues its job", async () => {
    const add = jest.spyOn(app.get(JobQueueService), "add").mockRejectedValue(new Error("down"));
    const { jobId } = await queuedJob(app, github);
    expect(add).toHaveBeenCalledWith(jobId);
    expect((await jobRow(jobId)).enqueuedAt).toBeNull();
    await sweeper.sweep();
    expect((await jobRow(jobId)).enqueuedAt).toBeNull();

    add.mockRestore();
    await sweeper.sweep();
    expect((await jobRow(jobId)).enqueuedAt).not.toBeNull();
    expect(await queuedInRedis(jobId)).toBe(1);
  });

  it("recovers when the first connection to Redis failed", async () => {
    const queue = new JobQueueService(
      { ...testConfig(), REDIS_URL: "redis://127.0.0.1:1" },
      { name: jobQueueNameOf(app) },
    );
    await expect(queue.add(randomUUID())).rejects.toThrow();
    (queue as unknown as { config: object }).config = testConfig();
    const id = randomUUID();
    await queue.add(id);
    expect(await queuedInRedis(id)).toBe(1);
    await queue.onApplicationShutdown();
  });

  it("adds a job again when Redis lost it, but not while it was added recently", async () => {
    const { jobId } = await queuedJob(app, github);
    await clearQueue();
    await sweeper.sweep();
    expect(await queuedInRedis(jobId)).toBe(0);
    await sweeper.sweep(new Date(Date.now() + REQUEUE_AFTER_MS + 1_000));
    expect(await queuedInRedis(jobId)).toBe(1);
  });

  it("a job delivered twice starts once", async () => {
    const { jobId } = await queuedJob(app, github);
    const statuses: number[] = [];
    const connection = createRedisClient(testConfig().REDIS_URL);
    connection.options.maxRetriesPerRequest = null;
    const worker = new Worker(
      jobQueueNameOf(app),
      async (job) => {
        const payload = JobQueuePayloadSchema.parse(job.data);
        const res = await asWorker(app, `/internal/jobs/${payload.jobId}/start`);
        statuses.push(res.status);
      },
      { connection },
    );
    worker.on("error", () => undefined);
    const delivered = async (count: number) => {
      for (let i = 0; i < 100 && statuses.length < count; i++) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      expect(statuses).toHaveLength(count);
      // The entry is removed after the handler returns; until then BullMQ ignores the same id.
      for (let i = 0; i < 100 && (await queuedInRedis(jobId)); i++) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    };
    try {
      await delivered(1);
      await app.get(JobQueueService).add(jobId);
      await delivered(2);
      expect(statuses).toEqual([200, 409]);
    } finally {
      await worker.close();
      connection.disconnect();
    }
  });

  it("fails a job whose lease expired, once, and frees its repository", async () => {
    const { jobId, run, repository } = await startedJob(app, github);
    await sweeper.sweep();
    expect((await jobRow(jobId)).status).toBe("running");

    const later = new Date(Date.now() + 10 * 60_000);
    await Promise.all([sweeper.sweep(later), sweeper.sweep(later)]);
    expect(await jobRow(jobId)).toMatchObject({ status: "failed", failureReason: "lease_expired" });
    const ends = await prisma.auditLog.findMany({
      where: { targetId: run.id, action: "job.finished" },
      select: { actorType: true, actorId: true },
    });
    expect(ends).toEqual([{ actorType: "system", actorId: "jobs" }]);
    const { cookie } = await signedInUser(prisma, "operator");
    await requestReview(app, repository.dbId, cookie).expect(202);
  });

  it("fails a job that no worker started in time", async () => {
    const { jobId, run } = await queuedJob(app, github);
    await sweeper.sweep(new Date(Date.now() + START_DEADLINE_MS + 1_000));
    expect((await jobRow(jobId)).failureReason).toBe("not_started");
    expect((await prisma.run.findUniqueOrThrow({ where: { id: run.id } })).status).toBe("failed");
  });

  it("deletes expired idempotency keys, more than one batch, and keeps the others", async () => {
    const userId = randomUUID();
    const key = (expiresAt: Date) => ({
      userId,
      method: "POST",
      route: "/x",
      key: randomUUID(),
      requestHash: "0".repeat(64),
      responseStatus: 200,
      responseBody: {},
      expiresAt,
    });
    const past = new Date(Date.now() - 1_000);
    await prisma.idempotencyKey.createMany({
      data: [
        ...Array.from({ length: PRUNE_BATCH + 5 }, () => key(past)),
        key(new Date(Date.now() + 60_000)),
      ],
    });
    await sweeper.sweep();
    expect(await prisma.idempotencyKey.count({ where: { userId } })).toBe(1);
  });

  describe("retention", () => {
    const report = (job: { jobId: string; leaseId: string }, events: object[]) =>
      asWorker(app, `/internal/jobs/${job.jobId}/events`, {
        leaseId: job.leaseId,
        events,
      }).expect(200);
    const eventsOf = (jobId: string) => prisma.jobEvent.count({ where: { jobId } });
    const endedAt = (jobId: string, ago: number) =>
      prisma.job.update({ where: { id: jobId }, data: { finishedAt: new Date(Date.now() - ago) } });

    // The oldest events come first, and other test files leave some.
    beforeEach(() => prisma.jobEvent.deleteMany());

    it("deletes a job's events 30 days after it ended, and keeps its findings and audit", async () => {
      const old = await startedJob(app, github);
      await report(old, [log(1), finding(2), succeeded(3)]);
      const recent = await startedJob(app, github);
      await report(recent, [log(1), succeeded(2)]);
      await endedAt(old.jobId, JOB_LOG_RETENTION_MS + 1_000);
      await endedAt(recent.jobId, JOB_LOG_RETENTION_MS - 60_000);

      await sweeper.sweep();
      expect(await eventsOf(old.jobId)).toBe(0);
      expect(await eventsOf(recent.jobId)).toBe(2);
      expect(await prisma.finding.count({ where: { jobId: old.jobId } })).toBe(1);
      expect(await jobRow(old.jobId)).toMatchObject({ status: "succeeded", turns: usage.turns });
      expect(
        await prisma.auditLog.count({ where: { targetId: old.run.id, action: "job.finished" } }),
      ).toBe(1);
    });

    it("deletes more than one batch, also behind a job that isn't old yet", async () => {
      const recent = await startedJob(app, github);
      await report(recent, [log(1), succeeded(2)]);
      const old = await startedJob(app, github);
      await report(old, [succeeded(1)]);
      await prisma.jobEvent.createMany({
        data: Array.from({ length: PRUNE_BATCH + 5 }, (_, i) => ({
          runId: old.run.id,
          jobId: old.jobId,
          ...log(i + 2),
          type: "log" as const,
        })),
      });
      await endedAt(old.jobId, JOB_LOG_RETENTION_MS + 1_000);
      await sweeper.sweep();
      expect(await eventsOf(old.jobId)).toBe(0);
      expect(await eventsOf(recent.jobId)).toBe(2);
    });

    it("keeps the events of a job that is still running", async () => {
      const job = await startedJob(app, github);
      await report(job, [log(1)]);
      await sweeper.sweep();
      expect(await eventsOf(job.jobId)).toBe(1);
    });

    it("clears the raw answer of a failed job 30 days after it ended", async () => {
      const failed = {
        seq: 1,
        type: "job_finished",
        payload: { outcome: "failed", reason: "invalid_output", usage, rawResult: "not json" },
      };
      const old = await startedJob(app, github);
      await report(old, [failed]);
      const recent = await startedJob(app, github);
      await report(recent, [failed]);
      await endedAt(old.jobId, JOB_LOG_RETENTION_MS + 1_000);

      await sweeper.sweep();
      expect(await jobRow(old.jobId)).toMatchObject({
        status: "failed",
        failureReason: "invalid_output",
        rawResult: null,
      });
      expect((await jobRow(recent.jobId)).rawResult).toBe("not json");
    });
  });

  it("a failing step doesn't stop the later ones", async () => {
    const add = jest.spyOn(app.get(JobQueueService), "add").mockRejectedValueOnce(new Error("x"));
    const { jobId } = await queuedJob(app, github);
    const running = await startedJob(app, github);
    const sweep = jest.spyOn(prisma.job, "findMany").mockRejectedValueOnce(new Error("down"));
    await sweeper.sweep(new Date(Date.now() + 10 * 60_000));
    expect(sweep.mock.calls.length).toBeGreaterThan(1);
    // The first step, expired leases, failed; adding jobs to the queue still happened.
    expect((await jobRow(running.jobId)).status).toBe("running");
    expect(add).toHaveBeenLastCalledWith(jobId);
    expect(await queuedInRedis(jobId)).toBe(1);
  });
});
