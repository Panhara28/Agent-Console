import { randomUUID } from "node:crypto";
import type { INestApplication } from "@nestjs/common";
import {
  FindingFixResponseSchema,
  IDEMPOTENCY_KEY_HEADER,
  PLAN_NOT_AWAITING,
  type Role,
  RunFixResponseSchema,
  RunSchema,
  SELF_APPROVAL_FORBIDDEN,
  StartJobResponseSchema,
} from "@agent-console/shared";
import request from "supertest";
import { JobSweeper } from "../src/jobs/job-sweeper.service";
import { PrismaService } from "../src/prisma/prisma.service";
import { FakeGitHub } from "./fake-github";
import { asWorker, createTestApp, postJson, signedInUser } from "./helpers";
import { finding, startedJob, succeeded, usage } from "./jobs";

const aPlan = {
  summary: "Use a parameterised query",
  text: "Change the query in a.ts, then add a test.",
  files: ["a.ts"],
};

describe.each([
  { name: "with separation of duties", separate: true },
  { name: "with separation of duties turned off", separate: false },
])("deciding a fix plan, $name (e2e)", ({ separate }) => {
  let app: INestApplication;
  let prisma: PrismaService;
  const github = new FakeGitHub("ghs_fix_approval");

  beforeAll(async () => {
    app = await createTestApp([], {
      githubFetch: github.fetch,
      config: { APPROVAL_SEPARATION_OF_DUTIES: separate },
    });
    prisma = app.get(PrismaService);
  });
  afterAll(() => app.close());

  const signedIn = (role: Role) => signedInUser(prisma, role);
  const report = (job: { jobId: string; leaseId: string }, events: object[]) =>
    asWorker(app, `/internal/jobs/${job.jobId}/events`, { leaseId: job.leaseId, events });
  const statusOf = async (id: string) =>
    (await prisma.finding.findUniqueOrThrow({ where: { id }, select: { status: true } })).status;
  const decide = (
    runId: string,
    what: "approve" | "reject",
    cookie: string,
    body: object = what === "reject" ? { reason: "The change is too wide for this finding" } : {},
  ) => postJson(app, `/runs/${runId}/fix/${what}`, body, cookie);

  /** A finding of a review that read the commit its repository had then. */
  async function reviewedFindingId() {
    const review = await startedJob(app, github);
    await asWorker(app, `/internal/jobs/${review.jobId}/source-token`, {
      leaseId: review.leaseId,
    }).expect(200);
    await report(review, [finding(1), succeeded(2)]).expect(200);
    const { id } = await prisma.finding.findFirstOrThrow({
      where: { runId: review.run.id },
      select: { id: true },
    });
    return id;
  }

  /** A plan that a user of this role asked for, and that the worker answered. */
  async function planned(role: Role = "operator") {
    const findingId = await reviewedFindingId();
    const requester = await signedIn(role);
    const run = RunSchema.parse(
      (
        await postJson(app, `/findings/${findingId}/fix`, {}, requester.cookie)
          .set(IDEMPOTENCY_KEY_HEADER, randomUUID())
          .expect(202)
      ).body,
    );
    const { id: jobId } = await prisma.job.findFirstOrThrow({
      where: { runId: run.id },
      select: { id: true },
    });
    const started = StartJobResponseSchema.parse(
      (await asWorker(app, `/internal/jobs/${jobId}/start`).expect(200)).body,
    );
    await report({ jobId, leaseId: started.leaseId }, [
      { seq: 1, type: "job_finished", payload: { outcome: "succeeded", usage, plan: aPlan } },
    ]).expect(200);
    return { findingId, planRunId: run.id, requester };
  }

  it("tells a finding's page about its latest plan and the run that carries it out", async () => {
    const empty = await reviewedFindingId();
    const viewer = await signedIn("viewer");
    const read = async (id: string) =>
      FindingFixResponseSchema.parse(
        (
          await request(app.getHttpServer())
            .get(`/findings/${id}/fix`)
            .set("Cookie", viewer.cookie)
            .expect(200)
        ).body,
      );
    expect(await read(empty)).toEqual({
      planRun: null,
      plan: null,
      implementRun: null,
      change: null,
    });

    const { findingId, planRunId } = await planned();
    expect(await read(findingId)).toMatchObject({
      planRun: { id: planRunId, status: "succeeded" },
      plan: { status: "awaiting_approval" },
      implementRun: null,
    });
    const approver = await signedIn("approver");
    const approved = RunFixResponseSchema.parse(
      (await decide(planRunId, "approve", approver.cookie).expect(200)).body,
    );
    expect(await read(findingId)).toMatchObject({
      plan: { status: "approved" },
      implementRun: { id: approved.implementRunId, status: "queued" },
    });
    await request(app.getHttpServer())
      .get(`/findings/${randomUUID()}/fix`)
      .set("Cookie", viewer.cookie)
      .expect(404);
    await request(app.getHttpServer()).get(`/findings/${findingId}/fix`).expect(401);
  });

  it("approves a plan, queues its fix and records who decided", async () => {
    const { findingId, planRunId } = await planned();
    const approver = await signedIn("approver");
    const res = await decide(planRunId, "approve", approver.cookie, {
      comment: "Looks right",
    }).expect(200);
    const answer = RunFixResponseSchema.parse(res.body);
    expect(answer.plan?.status).toBe("approved");
    const implement = await prisma.run.findUniqueOrThrow({
      where: { id: answer.implementRunId ?? "" },
      include: { jobs: true },
    });
    expect(implement).toMatchObject({
      type: "implement_fix",
      stage: "code",
      status: "queued",
      findingId,
      startedById: approver.userId,
    });
    expect(implement.commitSha).not.toBeNull();
    expect(implement.jobs[0]).toMatchObject({ maxTurns: 60, timeLimitSeconds: 1800 });
    expect(await statusOf(findingId)).toBe("fixing");
    const approval = await prisma.approval.findUniqueOrThrow({
      where: { runId_stage: { runId: planRunId, stage: "plan" } },
    });
    expect(approval).toMatchObject({
      decision: "approved",
      userId: approver.userId,
      comment: "Looks right",
    });
    const audit = await prisma.auditLog.findFirstOrThrow({
      where: { action: "fix_plan.approved", targetId: planRunId },
    });
    expect(audit.metadata).toMatchObject({ implementRunId: implement.id });
    expect(audit.metadata).not.toHaveProperty("selfApproved");
    expect(audit.metadata).toMatchObject({
      planSha256: expect.stringMatching(/^[0-9a-f]{64}$/),
      comment: "Looks right",
    });
    // The same plan can't be approved, or rejected, again.
    const again = await decide(planRunId, "approve", approver.cookie).expect(409);
    expect(again.body.code).toBe(PLAN_NOT_AWAITING);
    await decide(planRunId, "reject", approver.cookie).expect(409);
    expect(await prisma.run.count({ where: { findingId, type: "implement_fix" } })).toBe(1);
  });

  it(
    separate ? "refuses the person who asked for the plan" : "lets them, and says so",
    async () => {
      const { planRunId, requester } = await planned("approver");
      // An approver may ask for a plan; the requester here is an approver.
      const res = await decide(planRunId, "approve", requester.cookie);
      if (separate) {
        expect(res.status).toBe(403);
        expect(res.body.code).toBe(SELF_APPROVAL_FORBIDDEN);
        expect(
          (await prisma.fixPlan.findUniqueOrThrow({ where: { runId: planRunId } })).status,
        ).toBe("awaiting_approval");
        expect(await prisma.approval.count({ where: { runId: planRunId } })).toBe(0);
      } else {
        expect(res.status).toBe(200);
        const audit = await prisma.auditLog.findFirstOrThrow({
          where: { action: "fix_plan.approved", targetId: planRunId },
        });
        expect(audit.metadata).toMatchObject({ selfApproved: true });
      }
    },
  );

  it("is refused to operators and viewers", async () => {
    const { planRunId } = await planned();
    for (const role of ["operator", "viewer"] as const) {
      const { cookie } = await signedIn(role);
      await decide(planRunId, "approve", cookie).expect(403);
      await decide(planRunId, "reject", cookie).expect(403);
    }
    expect((await prisma.fixPlan.findUniqueOrThrow({ where: { runId: planRunId } })).status).toBe(
      "awaiting_approval",
    );
  });

  it("rejects a plan with a reason, and gives the finding back", async () => {
    const { findingId, planRunId, requester } = await planned("approver");
    const approver = await signedIn("approver");
    await decide(planRunId, "reject", approver.cookie, { reason: "short" }).expect(400);
    // Whoever asked for the plan may reject it too.
    const res = await decide(planRunId, "reject", requester.cookie).expect(200);
    expect(RunFixResponseSchema.parse(res.body).plan?.status).toBe("rejected");
    expect(await statusOf(findingId)).toBe("open");
    expect(
      await prisma.approval.findUniqueOrThrow({
        where: { runId_stage: { runId: planRunId, stage: "plan" } },
      }),
    ).toMatchObject({
      decision: "rejected",
      userId: requester.userId,
      comment: "The change is too wide for this finding",
    });
    await decide(planRunId, "approve", approver.cookie).expect(409);
    expect(await prisma.run.count({ where: { findingId, type: "implement_fix" } })).toBe(0);
    // It can be planned again.
    await postJson(app, `/findings/${findingId}/fix`, {}, requester.cookie)
      .set(IDEMPOTENCY_KEY_HEADER, randomUUID())
      .expect(202);
  });

  it("answers 404 for a run without a plan, and rejects unknown fields", async () => {
    const { cookie } = await signedIn("approver");
    await decide(randomUUID(), "approve", cookie).expect(404);
    const { planRunId } = await planned();
    await decide(planRunId, "approve", cookie, { comment: "x", extra: 1 }).expect(400);
  });

  it("expires an old plan: it can't be approved, and the sweep frees its finding", async () => {
    const { findingId, planRunId } = await planned();
    const old = new Date(Date.now() - 8 * 24 * 3600_000);
    await prisma.fixPlan.update({ where: { runId: planRunId }, data: { createdAt: old } });
    const approver = await signedIn("approver");
    const res = await decide(planRunId, "approve", approver.cookie).expect(409);
    expect(res.body.code).toBe(PLAN_NOT_AWAITING);

    await app.get(JobSweeper).sweep();
    expect((await prisma.fixPlan.findUniqueOrThrow({ where: { runId: planRunId } })).status).toBe(
      "expired",
    );
    expect(await statusOf(findingId)).toBe("open");
    const audit = await prisma.auditLog.findMany({
      where: { targetId: { in: [planRunId, findingId] } },
      orderBy: { id: "asc" },
    });
    expect(audit.map((row) => row.action)).toEqual(
      expect.arrayContaining(["fix_plan.expired", "finding.status_changed"]),
    );
    // A second sweep changes nothing.
    await app.get(JobSweeper).sweep();
    expect(
      await prisma.auditLog.count({ where: { action: "fix_plan.expired", targetId: planRunId } }),
    ).toBe(1);
  });

  it("gives the finding back when the approved fix fails", async () => {
    const { findingId, planRunId } = await planned();
    const approver = await signedIn("approver");
    const res = await decide(planRunId, "approve", approver.cookie).expect(200);
    const { implementRunId } = RunFixResponseSchema.parse(res.body);
    const { id: jobId } = await prisma.job.findFirstOrThrow({
      where: { runId: implementRunId ?? "" },
      select: { id: true },
    });
    const started = StartJobResponseSchema.parse(
      (await asWorker(app, `/internal/jobs/${jobId}/start`).expect(200)).body,
    );
    expect(started.type).toBe("implement_fix");
    // Carrying out a plan isn't built yet: a success can't count.
    await report({ jobId, leaseId: started.leaseId }, [
      { seq: 1, type: "job_finished", payload: { outcome: "succeeded", usage } },
    ]).expect(200);
    expect(await statusOf(findingId)).toBe("open");
    const fixRun = await request(app.getHttpServer())
      .get(`/runs/${implementRunId}/fix`)
      .set("Cookie", approver.cookie)
      .expect(200);
    expect(RunFixResponseSchema.parse(fixRun.body)).toMatchObject({
      planRunId,
      plan: { status: "approved" },
      implementRunId,
    });
  });
});
