import { randomUUID } from "node:crypto";
import { inspect } from "node:util";
import type { INestApplication, LoggerService } from "@nestjs/common";
import {
  MAX_FINDINGS_PER_JOB,
  SourceTokenResponseSchema,
  StartJobResponseSchema,
} from "@agent-console/shared";
import type Redis from "ioredis";
import request from "supertest";
import { JobsService } from "../src/jobs/jobs.service";
import { PrismaService } from "../src/prisma/prisma.service";
import { FakeGitHub, json } from "./fake-github";
import {
  asWorker,
  clearRedisPrefix,
  createTestApp,
  jobQueueNameOf,
  postJson,
  sendJson,
  signedInUser,
  testConfig,
  testRedis,
} from "./helpers";
import { finding, log, queuedJob, requestReview, startedJob, succeeded, usage } from "./jobs";

describe("/internal/jobs (e2e)", () => {
  const github = new FakeGitHub("ghs_internal-e2e");
  const logged: string[] = [];
  let app: INestApplication;
  let prisma: PrismaService;
  let redis: Redis;

  const start = (jobId: string) => asWorker(app, `/internal/jobs/${jobId}/start`);
  const sourceToken = (jobId: string, leaseId: string) =>
    asWorker(app, `/internal/jobs/${jobId}/source-token`, { leaseId });
  const send = (jobId: string, leaseId: string, events: object[]) =>
    asWorker(app, `/internal/jobs/${jobId}/events`, { leaseId, events });
  const jobRow = (id: string) => prisma.job.findUniqueOrThrow({ where: { id } });
  const runRow = (id: string) => prisma.run.findUniqueOrThrow({ where: { id } });
  const disable = (id: string) =>
    prisma.repository.update({ where: { id }, data: { disabledAt: new Date() } });
  const expire = (id: string) =>
    prisma.job.update({ where: { id }, data: { leaseExpiresAt: new Date(Date.now() - 1) } });
  const actionsOn = async (targetId: string) =>
    (
      await prisma.auditLog.findMany({
        where: { targetId },
        orderBy: { id: "asc" },
        select: { action: true, actorType: true },
      })
    ).map((row) => `${row.action} by ${row.actorType}`);

  beforeAll(async () => {
    const capture = (...args: unknown[]) =>
      void logged.push(args.map((a) => inspect(a, { depth: 10, showHidden: true })).join(" "));
    const logger: LoggerService = { log: capture, error: capture, warn: capture };
    app = await createTestApp([], { githubFetch: github.fetch, logger });
    prisma = app.get(PrismaService);
    redis = testRedis();
  });

  beforeEach(() => {
    github.calls.length = 0;
    github.revoked.length = 0;
    github.intercept = undefined;
  });

  afterAll(async () => {
    await clearRedisPrefix(redis, `bull:${jobQueueNameOf(app)}:`);
    await redis.quit();
    await app.close();
  });

  describe("access", () => {
    it("refuses a missing or wrong token, and an admin's session", async () => {
      const { jobId } = await queuedJob(app, github);
      const path = `/internal/jobs/${jobId}/start`;
      await request(app.getHttpServer()).post(path).send({}).expect(401);
      await asWorker(app, path, {}, `${testConfig().WORKER_API_TOKEN}x`).expect(401);
      const admin = await signedInUser(prisma, "admin");
      await postJson(app, path, {}, admin.cookie).expect(401);
      expect((await jobRow(jobId)).status).toBe("queued");
    });

    it("the worker's token opens nothing else", async () => {
      for (const path of ["/runs", "/repositories", "/audit-logs", "/auth/me"]) {
        await request(app.getHttpServer())
          .get(path)
          .set("Authorization", `Bearer ${testConfig().WORKER_API_TOKEN}`)
          .expect(401);
      }
    });

    it("validates ids and bodies", async () => {
      await start("not-a-uuid").expect(400);
      await start(randomUUID()).expect(404);
      const { jobId, leaseId } = await startedJob(app, github);
      await asWorker(app, `/internal/jobs/${jobId}/events`, {
        leaseId,
        events: [],
        status: "succeeded",
      }).expect(400);
    });
  });

  describe("start", () => {
    it("gives exactly one of several workers the job", async () => {
      const { jobId, run } = await queuedJob(app, github);
      const results = await Promise.all([1, 2, 3, 4].map(() => start(jobId)));
      expect(results.map((res) => res.status).sort()).toEqual([200, 409, 409, 409]);
      const won = StartJobResponseSchema.parse(results.find((res) => res.status === 200)?.body);
      expect(await jobRow(jobId)).toMatchObject({ status: "running", leaseId: won.leaseId });
      expect(await runRow(run.id)).toMatchObject({ status: "running" });
      expect(results.find((res) => res.status === 409)?.body).toMatchObject({
        code: "job_not_startable",
      });
      expect(await actionsOn(run.id)).toEqual(["run.requested by user", "job.started by agent"]);
    });

    it("cancels a user's queued reviews when the user is disabled, and nothing else", async () => {
      const { jobId, run, repository } = await queuedJob(app, github);
      const others = await queuedJob(app, github);
      const admin = await signedInUser(prisma, "admin");
      // The same user also has a review that is running.
      const running = await startedJob(app, github);
      await prisma.run.update({
        where: { id: running.run.id },
        data: { startedById: run.startedById },
      });

      await postJson(app, `/users/${run.startedById}/disable`, {}, admin.cookie).expect(200);
      expect(await jobRow(jobId)).toMatchObject({
        status: "failed",
        failureReason: "user_disabled",
        leaseId: null,
      });
      expect(await runRow(run.id)).toMatchObject({ status: "failed" });
      expect(await actionsOn(run.id)).toEqual(["run.requested by user", "job.finished by system"]);
      expect((await jobRow(others.jobId)).status).toBe("queued");
      expect((await jobRow(running.jobId)).status).toBe("running");
      await start(jobId).expect(409);

      // The repository is free for someone else's review.
      const { cookie } = await signedInUser(prisma, "operator");
      await requestReview(app, repository.dbId, cookie).expect(202);
    });

    it("still disables the user when the cancelling fails, and the job can't start", async () => {
      const { jobId, run } = await queuedJob(app, github);
      const admin = await signedInUser(prisma, "admin");
      const failing = jest
        .spyOn(app.get(JobsService), "cancelIfRefused")
        .mockRejectedValue(new Error("busy"));
      await postJson(app, `/users/${run.startedById}/disable`, {}, admin.cookie).expect(200);
      failing.mockRestore();
      expect((await jobRow(jobId)).status).toBe("queued");

      expect((await start(jobId).expect(409)).body).toMatchObject({ code: "job_not_startable" });
      expect(await jobRow(jobId)).toMatchObject({
        status: "failed",
        failureReason: "user_disabled",
      });
    });

    it("one job that can't be cancelled doesn't keep the others", async () => {
      const first = await queuedJob(app, github);
      const second = await queuedJob(app, github);
      await prisma.run.update({
        where: { id: second.run.id },
        data: { startedById: first.run.startedById },
      });
      const admin = await signedInUser(prisma, "admin");
      const failing = jest
        .spyOn(app.get(JobsService), "cancelIfRefused")
        .mockRejectedValueOnce(new Error("busy"));
      await postJson(app, `/users/${first.run.startedById}/disable`, {}, admin.cookie).expect(200);
      expect(failing).toHaveBeenCalledTimes(2);
      failing.mockRestore();
      const statuses = [(await jobRow(first.jobId)).status, (await jobRow(second.jobId)).status];
      expect(statuses.sort()).toEqual(["failed", "queued"]);
    });

    it("waits for a disable that is under way, and then doesn't start", async () => {
      const { jobId, run } = await queuedJob(app, github);
      const holder = new PrismaService(testConfig().DATABASE_URL);
      let starting: Promise<number> | undefined;
      try {
        await holder.$transaction(async (tx) => {
          await tx.user.update({
            where: { id: run.startedById },
            data: { disabledAt: new Date() },
          });
          starting = start(jobId).then((res) => res.status);
          await new Promise((resolve) => setTimeout(resolve, 500));
        });
        expect(await starting).toBe(409);
        expect((await jobRow(jobId)).failureReason).toBe("user_disabled");
      } finally {
        await holder.$disconnect();
      }
    });

    it("cancels a user's queued reviews when the user loses the operator role", async () => {
      const { jobId, run } = await queuedJob(app, github);
      const others = await queuedJob(app, github);
      const running = await startedJob(app, github);
      await prisma.run.update({
        where: { id: running.run.id },
        data: { startedById: run.startedById },
      });
      const admin = await signedInUser(prisma, "admin");
      const setRole = (role: string) =>
        sendJson(app, "patch", `/users/${run.startedById}/role`, { role }, admin.cookie).expect(
          200,
        );

      // These roles may start reviews too.
      for (const role of ["approver", "admin", "operator"]) await setRole(role);
      expect((await jobRow(jobId)).status).toBe("queued");

      await setRole("viewer");
      expect(await jobRow(jobId)).toMatchObject({
        status: "failed",
        failureReason: "user_role_lost",
        leaseId: null,
      });
      expect(await runRow(run.id)).toMatchObject({ status: "failed" });
      expect(await actionsOn(run.id)).toEqual(["run.requested by user", "job.finished by system"]);
      expect((await jobRow(others.jobId)).status).toBe("queued");
      expect((await jobRow(running.jobId)).status).toBe("running");
      await start(jobId).expect(409);
    });

    it("doesn't start the job of a user who lost the role, if the cancelling missed it", async () => {
      const { jobId, run } = await queuedJob(app, github);
      await prisma.user.update({ where: { id: run.startedById }, data: { role: "viewer" } });
      expect((await start(jobId).expect(409)).body).toMatchObject({ code: "job_not_startable" });
      expect((await jobRow(jobId)).failureReason).toBe("user_role_lost");
    });

    it.each([
      ["a demotion", "operator", "viewer", "failed", "user_role_lost"],
      ["a promotion", "viewer", "operator", "queued", null],
    ] as const)(
      "cancelling waits for %s that is under way, and follows it",
      async (_name, from, to, status, failureReason) => {
        const { jobId, run } = await queuedJob(app, github);
        const where = { id: run.startedById };
        await prisma.user.update({ where, data: { role: from } });
        const holder = new PrismaService(testConfig().DATABASE_URL);
        let cancelling: Promise<void> | undefined;
        try {
          await holder.$transaction(async (tx) => {
            await tx.user.update({ where, data: { role: to } });
            cancelling = app.get(JobsService).cancelQueuedOf(run.startedById);
            await new Promise((resolve) => setTimeout(resolve, 500));
          });
          await cancelling;
          expect(await jobRow(jobId)).toMatchObject({ status, failureReason });
        } finally {
          await holder.$disconnect();
        }
      },
    );

    it("fails the job of a disabled repository instead", async () => {
      const { jobId, run, repository } = await queuedJob(app, github);
      await disable(repository.dbId);
      await start(jobId).expect(409);
      expect(await jobRow(jobId)).toMatchObject({
        status: "failed",
        failureReason: "repository_disabled",
        leaseId: null,
      });
      expect(await runRow(run.id)).toMatchObject({ status: "failed" });
      expect(await actionsOn(run.id)).toEqual(["run.requested by user", "job.finished by system"]);
    });
  });

  describe("source-token", () => {
    it("issues one token per job, pins the commit, and stores or logs the token nowhere", async () => {
      const { jobId, leaseId, run, repository } = await startedJob(app, github);
      const res = await sourceToken(jobId, leaseId).expect(200);
      const source = SourceTokenResponseSchema.parse(res.body);
      expect(res.headers["cache-control"]).toBe("no-store");
      expect(source).toMatchObject({ owner: repository.owner, commitSha: repository.headSha });
      expect((await runRow(run.id)).commitSha).toBe(repository.headSha);
      expect(await actionsOn(repository.dbId)).toEqual(["job.source_token_issued by agent"]);

      const again = await sourceToken(jobId, leaseId).expect(409);
      expect(again.body).toMatchObject({ code: "source_token_already_issued" });
      expect(github.calls.filter((call) => call.includes("access_tokens"))).toHaveLength(1);

      const stored = inspect(
        [
          await jobRow(jobId),
          await runRow(run.id),
          await prisma.auditLog.findMany({ where: { targetId: repository.dbId } }),
          await redis.hgetall(`bull:${jobQueueNameOf(app)}:${jobId}`),
        ],
        { depth: 10 },
      );
      expect(stored).not.toContain(source.token);
      expect(logged.join("\n")).not.toContain(source.token);
    });

    it("two requests at once get one token", async () => {
      const { jobId, leaseId } = await startedJob(app, github);
      const results = await Promise.all([1, 2].map(() => sourceToken(jobId, leaseId)));
      expect(results.map((res) => res.status).sort()).toEqual([200, 409]);
    });

    it("refuses another lease, an expired one and a disabled repository", async () => {
      const job = await startedJob(app, github);
      await sourceToken(job.jobId, randomUUID()).expect(409);
      await expire(job.jobId);
      await sourceToken(job.jobId, job.leaseId).expect(409);
      const other = await startedJob(app, github);
      await disable(other.repository.dbId);
      const res = await sourceToken(other.jobId, other.leaseId).expect(409);
      expect(res.body).toMatchObject({ code: "job_lease_lost" });
      expect(github.calls).toEqual([]);
      expect((await jobRow(other.jobId)).failureReason).toBe("repository_disabled");
    });

    it("revokes the token when the repository is disabled during the GitHub calls", async () => {
      const { jobId, leaseId, run, repository } = await startedJob(app, github);
      github.intercept = async (call) => {
        if (call.includes("/git/ref/")) await disable(repository.dbId);
        return undefined;
      };
      const res = await sourceToken(jobId, leaseId).expect(409);
      expect(inspect(res.body)).not.toContain("ghs_");
      expect(github.revoked).toHaveLength(1);
      expect(await runRow(run.id)).toMatchObject({ status: "failed", commitSha: null });
      expect(await actionsOn(repository.dbId)).toEqual([]);
    });

    it("answers source_unavailable when GitHub fails, and doesn't try again", async () => {
      const { jobId, leaseId } = await startedJob(app, github);
      github.intercept = () => json(500, { message: "canary-from-github" });
      const res = await sourceToken(jobId, leaseId).expect(409);
      expect(res.body).toMatchObject({ code: "source_unavailable" });
      expect(inspect(res.body) + logged.join("\n")).not.toContain("canary-from-github");
      github.intercept = undefined;
      await sourceToken(jobId, leaseId).expect(409);
    });
  });

  describe("events", () => {
    it("stores each event once, whatever is sent again, and refuses a gap", async () => {
      const { jobId, leaseId } = await startedJob(app, github);
      await send(jobId, leaseId, [log(1), log(2)]).expect(200);
      const replay = await send(jobId, leaseId, [log(1, "changed"), log(2), log(3)]).expect(200);
      expect(replay.body).toMatchObject({ lastSeq: 3 });
      const gap = await send(jobId, leaseId, [log(5)]).expect(409);
      expect(gap.body).toMatchObject({ code: "job_events_gap" });
      const rows = await prisma.jobEvent.findMany({ where: { jobId }, orderBy: { id: "asc" } });
      expect(rows.map((row) => row.seq)).toEqual([1, 2, 3]);
      expect(rows[0]?.payload).toEqual(log(1).payload);
    });

    it("the same batch sent twice at once is stored once", async () => {
      const { jobId, leaseId } = await startedJob(app, github);
      const batch = [log(1), log(2)];
      const results = await Promise.all([1, 2, 3].map(() => send(jobId, leaseId, batch)));
      expect(results.map((res) => res.status)).toEqual([200, 200, 200]);
      expect(await prisma.jobEvent.count({ where: { jobId } })).toBe(2);
    });

    it("an empty batch renews the lease, but not past the time limit", async () => {
      const { jobId, leaseId } = await startedJob(app, github);
      const soon = new Date(Date.now() + 5_000);
      await prisma.job.update({ where: { id: jobId }, data: { leaseExpiresAt: soon } });
      await send(jobId, leaseId, []).expect(200);
      expect((await jobRow(jobId)).leaseExpiresAt?.getTime()).toBeGreaterThan(soon.getTime());

      const { timeLimitSeconds } = await jobRow(jobId);
      const startedAt = new Date(Date.now() - timeLimitSeconds * 1000 - 110_000);
      await prisma.job.update({ where: { id: jobId }, data: { startedAt } });
      await send(jobId, leaseId, []).expect(200);
      const end = (await jobRow(jobId)).leaseExpiresAt?.getTime() ?? 0;
      expect(end).toBe(startedAt.getTime() + timeLimitSeconds * 1000 + 120_000);
    });

    it("refuses a stale lease: another worker's, an expired one, or before the start", async () => {
      const queued = await queuedJob(app, github);
      await send(queued.jobId, randomUUID(), [log(1)]).expect(409);
      const { jobId, leaseId } = await startedJob(app, github);
      const other = await send(jobId, randomUUID(), [log(1)]).expect(409);
      expect(other.body).toMatchObject({ code: "job_lease_lost" });
      await expire(jobId);
      await send(jobId, leaseId, [succeeded(1)]).expect(409);
      expect((await jobRow(jobId)).status).toBe("running");
      expect(await prisma.jobEvent.count({ where: { jobId } })).toBe(0);
    });

    it("stops the job when its repository is disabled", async () => {
      const { jobId, leaseId, run, repository } = await startedJob(app, github);
      await disable(repository.dbId);
      await send(jobId, leaseId, [finding(1), succeeded(2)]).expect(409);
      expect(await jobRow(jobId)).toMatchObject({
        status: "failed",
        failureReason: "repository_disabled",
      });
      expect(await prisma.finding.count({ where: { runId: run.id } })).toBe(0);
    });

    it("refuses a stage that this kind of run doesn't have", async () => {
      const { jobId, leaseId, run } = await startedJob(app, github);
      const stage = (seq: number, name: string) => ({
        seq,
        type: "stage_changed",
        payload: { stage: name },
      });
      await send(jobId, leaseId, [stage(1, "production")]).expect(400);
      await send(jobId, leaseId, [stage(1, "security_review")]).expect(200);
      expect((await runRow(run.id)).stage).toBe("security_review");
    });

    it("success saves the findings; repeating the last report is accepted and changes nothing", async () => {
      const { jobId, leaseId, run } = await startedJob(app, github);
      await send(jobId, leaseId, [finding(1), finding(2), finding(3, { line: 8 })]).expect(200);
      expect(await prisma.finding.count({ where: { runId: run.id } })).toBe(0);
      const last = [succeeded(4)];
      const done = await send(jobId, leaseId, last).expect(200);
      expect(done.body).toEqual({ lastSeq: 4, leaseExpiresAt: null });
      await send(jobId, leaseId, last).expect(200);
      await send(jobId, leaseId, [log(5)]).expect(409);
      await start(jobId).expect(409);

      // The exact repeat is dropped; the one on another line isn't.
      const rows = await prisma.finding.findMany({ where: { runId: run.id } });
      expect(rows.map((row) => row.line).sort()).toEqual([7, 8]);
      const { costUsd, ...counts } = usage;
      expect(await jobRow(jobId)).toMatchObject({ status: "succeeded", ...counts });
      expect((await runRow(run.id)).costUsd.toNumber()).toBe(costUsd);
      expect(await actionsOn(run.id)).toEqual([
        "run.requested by user",
        "job.started by agent",
        "job.finished by agent",
      ]);
    });

    it("failure keeps the raw answer on the job only, and saves no findings", async () => {
      const { jobId, leaseId, run } = await startedJob(app, github);
      const rawResult = "raw-answer-canary";
      const failed = {
        seq: 2,
        type: "job_finished",
        payload: { outcome: "failed", reason: "invalid_output", usage, rawResult },
      };
      await send(jobId, leaseId, [finding(1), failed]).expect(200);
      expect(await jobRow(jobId)).toMatchObject({ failureReason: "invalid_output", rawResult });
      expect(await prisma.finding.count({ where: { runId: run.id } })).toBe(0);
      const events = await prisma.jobEvent.findMany({ where: { jobId } });
      const { cookie } = await signedInUser(prisma, "admin");
      const read = await request(app.getHttpServer()).get(`/runs/${run.id}`).set("Cookie", cookie);
      expect(read.body).toMatchObject({ status: "failed", failureReason: "invalid_output" });
      expect(JSON.stringify([events.map((row) => row.payload), read.body])).not.toContain(
        rawResult,
      );
    });

    it("saves as many findings as a job may report, all at their largest", async () => {
      const { jobId, leaseId, run } = await startedJob(app, github);
      const wide = (length: number) => "\u6f22".repeat(length);
      const largest = {
        category: wide(100),
        file: wide(1024),
        title: wide(300),
        exploitScenario: wide(8_000),
        fix: wide(8_000),
      };
      // Straight into the table: one request holds only one finding of this size.
      for (let from = 1; from <= MAX_FINDINGS_PER_JOB; from += 50) {
        await prisma.jobEvent.createMany({
          data: Array.from({ length: 50 }, (_, i) => ({
            runId: run.id,
            jobId,
            seq: from + i,
            type: "finding" as const,
            payload: finding(from + i, { ...largest, line: from + i }).payload,
          })),
        });
      }
      await prisma.job.update({ where: { id: jobId }, data: { lastSeq: MAX_FINDINGS_PER_JOB } });
      await send(jobId, leaseId, [succeeded(MAX_FINDINGS_PER_JOB + 1)]).expect(200);
      expect(await prisma.finding.count({ where: { runId: run.id } })).toBe(MAX_FINDINGS_PER_JOB);
    }, 30_000);

    it("a job that reports too many findings fails", async () => {
      const { jobId, leaseId, run } = await startedJob(app, github);
      const total = MAX_FINDINGS_PER_JOB + 1;
      for (let from = 1; from <= total; from += 100) {
        const count = Math.min(100, total - from + 1);
        const batch = Array.from({ length: count }, (_, i) =>
          finding(from + i, { line: from + i }),
        );
        await send(jobId, leaseId, batch).expect(200);
      }
      await send(jobId, leaseId, [succeeded(total + 1)]).expect(200);
      expect((await jobRow(jobId)).failureReason).toBe("invalid_output");
      expect(await prisma.finding.count({ where: { runId: run.id } })).toBe(0);
    });
  });
});
