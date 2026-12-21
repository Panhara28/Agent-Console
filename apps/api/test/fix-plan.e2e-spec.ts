import { randomUUID } from "node:crypto";
import type { INestApplication } from "@nestjs/common";
import {
  FINDING_NOT_OPEN,
  FIX_ALREADY_ACTIVE,
  FindingExplanationResponseSchema,
  IDEMPOTENCY_KEY_HEADER,
  type Role,
  RunFixResponseSchema,
  RunSchema,
  SourceTokenResponseSchema,
  StartJobResponseSchema,
} from "@agent-console/shared";
import request from "supertest";
import { PrismaService } from "../src/prisma/prisma.service";
import { FakeGitHub } from "./fake-github";
import { asWorker, createTestApp, postJson, signedInUser } from "./helpers";
import { aFinding, finding, startedJob, succeeded, usage } from "./jobs";

describe("planning a fix (e2e)", () => {
  let app: INestApplication;
  let prisma: PrismaService;
  const github = new FakeGitHub("ghs_fix_plan");

  beforeAll(async () => {
    app = await createTestApp([], { githubFetch: github.fetch });
    prisma = app.get(PrismaService);
  });
  afterAll(() => app.close());

  const signedIn = async (role: Role) => signedInUser(prisma, role);
  const fix = (id: string, cookie: string, key: string = randomUUID()) =>
    postJson(app, `/findings/${id}/fix`, {}, cookie).set(IDEMPOTENCY_KEY_HEADER, key);
  const report = (job: { jobId: string; leaseId: string }, events: object[]) =>
    asWorker(app, `/internal/jobs/${job.jobId}/events`, { leaseId: job.leaseId, events });
  const planned = (plan?: object) => ({
    seq: 1,
    type: "job_finished",
    payload: { outcome: "succeeded", usage, ...(plan ? { plan } : {}) },
  });
  const aPlan = {
    summary: "Use a parameterised query",
    text: "<b>Change the query in a.ts</b>\nThen add a test.",
    files: ["a.ts", "a.test.ts"],
  };
  const statusOf = async (id: string) =>
    (await prisma.finding.findUniqueOrThrow({ where: { id }, select: { status: true } })).status;

  /** A finding from a review that read the commit its repository had then. */
  async function reviewedFinding() {
    const job = await startedJob(app, github);
    const token = await asWorker(app, `/internal/jobs/${job.jobId}/source-token`, {
      leaseId: job.leaseId,
    }).expect(200);
    const { commitSha } = SourceTokenResponseSchema.parse(token.body);
    await report(job, [finding(1), succeeded(2)]).expect(200);
    const { id } = await prisma.finding.findFirstOrThrow({
      where: { runId: job.run.id },
      select: { id: true },
    });
    return { id, commitSha, runId: job.run.id };
  }

  /** A plan requested and started. */
  async function planning(findingId: string) {
    const { cookie } = await signedIn("operator");
    const run = RunSchema.parse((await fix(findingId, cookie).expect(202)).body);
    const job = await prisma.job.findFirstOrThrow({
      where: { runId: run.id },
      select: { id: true },
    });
    const res = await asWorker(app, `/internal/jobs/${job.id}/start`).expect(200);
    const started = StartJobResponseSchema.parse(res.body);
    return { run, started, jobId: job.id, leaseId: started.leaseId };
  }

  const fixOf = async (runId: string) => {
    const { cookie } = await signedIn("viewer");
    const res = await request(app.getHttpServer())
      .get(`/runs/${runId}/fix`)
      .set("Cookie", cookie)
      .expect(200);
    return RunFixResponseSchema.parse(res.body);
  };

  it("queues a plan run with the finding, its own limits and the reviewed commit", async () => {
    const target = await reviewedFinding();
    const job = await planning(target.id);
    expect(job.run).toMatchObject({
      type: "plan_fix",
      stage: "plan",
      findingId: target.id,
      commitSha: target.commitSha,
    });
    expect(job.started.limits).toEqual({ maxTurns: 30, maxCostUsd: 2, timeLimitSeconds: 900 });
    expect(job.started.finding).toEqual(aFinding);
    expect(await statusOf(target.id)).toBe("fixing");
    const audit = await prisma.auditLog.findFirst({
      where: { action: "finding.status_changed", targetId: target.id },
    });
    expect(audit?.metadata).toMatchObject({ from: "open", to: "fixing", runId: job.run.id });

    const token = await asWorker(app, `/internal/jobs/${job.jobId}/source-token`, {
      leaseId: job.leaseId,
    }).expect(200);
    expect(SourceTokenResponseSchema.parse(token.body).commitSha).toBe(target.commitSha);
  });

  it("stores the plan when the job succeeds, and keeps the finding in `fixing`", async () => {
    const { id } = await reviewedFinding();
    const job = await planning(id);
    expect(await fixOf(job.run.id)).toMatchObject({ findingId: id, plan: null });

    await report(job, [planned(aPlan)]).expect(200);
    expect(await fixOf(job.run.id)).toEqual({
      findingId: id,
      planRunId: job.run.id,
      plan: { status: "awaiting_approval", ...aPlan, createdAt: expect.any(String) },
      implementRunId: null,
      change: null,
    });
    expect(await statusOf(id)).toBe("fixing");
    // Only in its own table, not in the run's events.
    const event = await prisma.jobEvent.findFirstOrThrow({
      where: { jobId: job.jobId, type: "job_finished" },
    });
    expect(JSON.stringify(event.payload)).not.toContain("parameterised");
  });

  it("fails a job that answers no plan, and gives the finding back", async () => {
    const { id } = await reviewedFinding();
    const job = await planning(id);
    await report(job, [finding(1)]).expect(400);
    await report(job, [planned()]).expect(200);
    const run = await prisma.run.findUniqueOrThrow({ where: { id: job.run.id } });
    expect(run.status).toBe("failed");
    expect(await fixOf(job.run.id)).toMatchObject({ plan: null });
    expect(await statusOf(id)).toBe("open");
    const audit = await prisma.auditLog.findMany({
      where: { action: "finding.status_changed", targetId: id },
      orderBy: { id: "asc" },
    });
    expect(audit.map((row) => row.metadata)).toMatchObject([
      { from: "open", to: "fixing" },
      { from: "fixing", to: "open", reason: "invalid_output" },
    ]);
  });

  it("gives the finding back when the job fails, and lets it be planned again", async () => {
    const { id } = await reviewedFinding();
    const job = await planning(id);
    await report(job, [
      {
        seq: 1,
        type: "job_finished",
        payload: { outcome: "failed", reason: "agent_error", usage },
      },
    ]).expect(200);
    expect(await statusOf(id)).toBe("open");
    await planning(id);
    expect(await statusOf(id)).toBe("fixing");
  });

  it("is refused to viewers, and runs one plan at a time per finding", async () => {
    const { id } = await reviewedFinding();
    const viewer = await signedIn("viewer");
    await fix(id, viewer.cookie).expect(403);
    const { cookie } = await signedIn("approver");
    await fix(id, cookie).expect(202);
    const again = await fix(id, cookie).expect(409);
    // The finding is no longer open, which is the first thing the API sees.
    expect(again.body.code).toBe(FINDING_NOT_OPEN);
  });

  it("reports an active plan when the finding was opened again by hand", async () => {
    const { id } = await reviewedFinding();
    const { cookie } = await signedIn("operator");
    await fix(id, cookie).expect(202);
    await prisma.finding.update({ where: { id }, data: { status: "open" } });
    const again = await fix(id, cookie).expect(409);
    expect(again.body.code).toBe(FIX_ALREADY_ACTIVE);
  });

  it("answers a repeated request with the same run, and takes one key per body", async () => {
    const { id } = await reviewedFinding();
    const { cookie } = await signedIn("operator");
    const key = randomUUID();
    const first = await fix(id, cookie, key).expect(202);
    const second = await fix(id, cookie, key).expect(202);
    expect(second.body.id).toBe(first.body.id);
    expect(await prisma.run.count({ where: { findingId: id, type: "plan_fix" } })).toBe(1);
  });

  it("refuses a finding that isn't open, a missing one, and a review without a commit", async () => {
    const { cookie } = await signedIn("operator");
    const ignored = await reviewedFinding();
    await prisma.finding.update({ where: { id: ignored.id }, data: { status: "ignored" } });
    const refused = await fix(ignored.id, cookie).expect(409);
    expect(refused.body.code).toBe(FINDING_NOT_OPEN);

    await fix(randomUUID(), cookie).expect(404);

    const unknown = await reviewedFinding();
    await prisma.run.update({ where: { id: unknown.runId }, data: { commitSha: null } });
    await fix(unknown.id, cookie).expect(409);
    expect(await statusOf(unknown.id)).toBe("open");
  });

  it("keeps the explanation's answer apart from a plan's run", async () => {
    const { id } = await reviewedFinding();
    const { cookie } = await signedIn("operator");
    await fix(id, cookie).expect(202);
    const res = await request(app.getHttpServer())
      .get(`/findings/${id}/explanation`)
      .set("Cookie", cookie)
      .expect(200);
    expect(FindingExplanationResponseSchema.parse(res.body)).toEqual({
      explanation: null,
      run: null,
    });
    // An explanation can still be asked for while a plan is waiting.
    await postJson(app, `/findings/${id}/explain`, {}, cookie)
      .set(IDEMPOTENCY_KEY_HEADER, randomUUID())
      .expect(202);
  });

  it("answers 404 for a run that isn't a fix", async () => {
    const { runId } = await reviewedFinding();
    const { cookie } = await signedIn("viewer");
    await request(app.getHttpServer()).get(`/runs/${runId}/fix`).set("Cookie", cookie).expect(404);
  });
});
