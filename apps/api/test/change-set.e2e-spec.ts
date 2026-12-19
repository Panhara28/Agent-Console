import { randomUUID } from "node:crypto";
import type { INestApplication } from "@nestjs/common";
import {
  IDEMPOTENCY_KEY_HEADER,
  RunFixResponseSchema,
  RunSchema,
  StartJobResponseSchema,
} from "@agent-console/shared";
import request from "supertest";
import { PrismaService } from "../src/prisma/prisma.service";
import { FakeGitHub } from "./fake-github";
import { asWorker, createTestApp, postJson, signedInUser, testConfig } from "./helpers";
import { finding, startedJob, succeeded, usage } from "./jobs";

const aPlan = { summary: "Use a parameterised query", text: "Change a.ts.", files: ["a.ts"] };
const aChange = {
  summary: "Parameterised the query",
  files: [
    { path: "a.ts", action: "modify", mode: "100644", content: "const q = 1;\n" },
    { path: "a.test.ts", action: "create", mode: "100644", content: "test();\n" },
    { path: "old.ts", action: "delete", mode: "100644" },
  ],
};

describe("receiving a change set (e2e)", () => {
  let app: INestApplication;
  let prisma: PrismaService;
  const github = new FakeGitHub("ghs_change_set");

  beforeAll(async () => {
    app = await createTestApp([], { githubFetch: github.fetch });
    prisma = app.get(PrismaService);
  });
  afterAll(() => app.close());

  const report = (job: { jobId: string; leaseId: string }, events: object[]) =>
    asWorker(app, `/internal/jobs/${job.jobId}/events`, { leaseId: job.leaseId, events });
  const send = (
    job: { jobId: string; leaseId: string },
    changeSet: object,
    leaseId = job.leaseId,
  ) => asWorker(app, `/internal/jobs/${job.jobId}/change-set`, { leaseId, changeSet });
  const statusOf = async (id: string) =>
    (await prisma.finding.findUniqueOrThrow({ where: { id }, select: { status: true } })).status;

  /** A plan that was made and approved, and its implement job, started. */
  async function implementing() {
    const review = await startedJob(app, github);
    await asWorker(app, `/internal/jobs/${review.jobId}/source-token`, {
      leaseId: review.leaseId,
    }).expect(200);
    await report(review, [finding(1), succeeded(2)]).expect(200);
    const { id: findingId } = await prisma.finding.findFirstOrThrow({
      where: { runId: review.run.id },
      select: { id: true },
    });
    const operator = await signedInUser(prisma, "operator");
    const planRun = RunSchema.parse(
      (
        await postJson(app, `/findings/${findingId}/fix`, {}, operator.cookie)
          .set(IDEMPOTENCY_KEY_HEADER, randomUUID())
          .expect(202)
      ).body,
    );
    const start = async (runId: string) => {
      const { id } = await prisma.job.findFirstOrThrow({ where: { runId }, select: { id: true } });
      const started = StartJobResponseSchema.parse(
        (await asWorker(app, `/internal/jobs/${id}/start`).expect(200)).body,
      );
      return { jobId: id, leaseId: started.leaseId };
    };
    const planJob = await start(planRun.id);
    await report(planJob, [
      { seq: 1, type: "job_finished", payload: { outcome: "succeeded", usage, plan: aPlan } },
    ]).expect(200);
    const approver = await signedInUser(prisma, "approver");
    const approved = RunFixResponseSchema.parse(
      (await postJson(app, `/runs/${planRun.id}/fix/approve`, {}, approver.cookie).expect(200))
        .body,
    );
    const implementRunId = approved.implementRunId ?? "";
    return { findingId, planRun, implementRunId, job: await start(implementRunId), planJob };
  }

  it("keeps the change set of an approved run, and finishes the job", async () => {
    const { findingId, implementRunId, job } = await implementing();
    await send(job, aChange).expect(200, { files: 3 });
    const row = await prisma.fixChange.findUniqueOrThrow({ where: { runId: implementRunId } });
    const run = await prisma.run.findUniqueOrThrow({ where: { id: implementRunId } });
    expect(row).toMatchObject({
      jobId: job.jobId,
      baseSha: run.commitSha,
      branch: `agent-console/fix-${implementRunId}`,
      summary: aChange.summary,
      commitSha: null,
      pullRequestNumber: null,
    });
    // The list of files has no text; the text is in `content`.
    expect(row.files).toEqual([
      { path: "a.ts", action: "modify", mode: "100644", bytes: 13 },
      { path: "a.test.ts", action: "create", mode: "100644", bytes: 8 },
      { path: "old.ts", action: "delete", mode: "100644", bytes: 0 },
    ]);
    expect(JSON.parse(row.content ?? "")).toEqual(aChange.files);
    const audit = await prisma.auditLog.findFirstOrThrow({
      where: { action: "fix.change_received", targetId: implementRunId },
    });
    expect(JSON.stringify(audit.metadata)).not.toContain("const q");

    await report(job, [
      { seq: 1, type: "job_finished", payload: { outcome: "succeeded", usage } },
    ]).expect(200);
    expect((await prisma.run.findUniqueOrThrow({ where: { id: implementRunId } })).status).toBe(
      "succeeded",
    );
    // Publishing comes in the next step: the finding stays in `fixing`.
    expect(await statusOf(findingId)).toBe("fixing");
  });

  it("accepts the same change set again, and refuses a different one", async () => {
    const { implementRunId, job } = await implementing();
    await send(job, aChange).expect(200);
    await send(job, aChange).expect(200);
    // The same files with another summary is a different change set too.
    expect((await send(job, { ...aChange, summary: "Another" }).expect(409)).body.code).toBe(
      "change_set_already_received",
    );
    const other = { ...aChange, summary: "Another" };
    const res = await send(job, { ...other, files: [aChange.files[0]] }).expect(409);
    expect(res.body.code).toBe("change_set_already_received");
    expect(await prisma.fixChange.count({ where: { runId: implementRunId } })).toBe(1);
  });

  it("fails a job that finished without a change set, and gives the finding back", async () => {
    const { findingId, implementRunId, job } = await implementing();
    await report(job, [
      { seq: 1, type: "job_finished", payload: { outcome: "succeeded", usage } },
    ]).expect(200);
    const run = await prisma.run.findUniqueOrThrow({ where: { id: implementRunId } });
    expect(run.status).toBe("failed");
    expect(await statusOf(findingId)).toBe("open");
  });

  it("is refused for a plan that isn't approved for the run", async () => {
    const { planRun, job } = await implementing();
    await prisma.fixPlan.update({ where: { runId: planRun.id }, data: { status: "rejected" } });
    const res = await send(job, aChange).expect(409);
    expect(res.body.code).toBe("not_approved");
    await prisma.fixPlan.update({ where: { runId: planRun.id }, data: { status: "approved" } });
    await prisma.approval.update({
      where: { runId_stage: { runId: planRun.id, stage: "plan" } },
      data: { decision: "rejected" },
    });
    expect((await send(job, aChange).expect(409)).body.code).toBe("not_approved");
  });

  it("is refused without the lease, for other job types and for a bad change set", async () => {
    const { planJob, job } = await implementing();
    expect((await send(job, aChange, randomUUID()).expect(409)).body.code).toBe("job_lease_lost");
    await send(planJob, aChange).expect(409);
    await request(app.getHttpServer())
      .post(`/internal/jobs/${job.jobId}/change-set`)
      .send({ leaseId: job.leaseId, changeSet: aChange })
      .expect(401);
    const bad = [
      { ...aChange, files: [{ ...aChange.files[0], path: ".github/workflows/x.yml" }] },
      { ...aChange, files: [aChange.files[0], { ...aChange.files[0], path: "A.ts" }] },
      { ...aChange, files: [] },
      { ...aChange, extra: 1 },
      { ...aChange, files: [{ ...aChange.files[0], content: undefined }] },
    ];
    for (const changeSet of bad) await send(job, changeSet).expect(400);
  });

  it("takes up to 2 MB, and nothing larger", async () => {
    const { implementRunId, job } = await implementing();
    // 4 files of 200 KB: well over the general 100 KB limit, and inside the change set's own.
    const files = ["a", "b", "c", "d"].map((n) => ({
      path: `${n}.txt`,
      action: "create",
      mode: "100644",
      content: "x".repeat(200_000),
    }));
    await send(job, { summary: "big", files }).expect(200);
    expect(await prisma.fixChange.count({ where: { runId: implementRunId } })).toBe(1);
    // Only JSON gets the larger limit.
    const text = JSON.stringify({ leaseId: job.leaseId, changeSet: { summary: "s", files } });
    await request(app.getHttpServer())
      .post(`/internal/jobs/${job.jobId}/change-set`)
      .set("Authorization", `Bearer ${testConfig().WORKER_API_TOKEN}`)
      .set("Content-Type", "text/plain")
      .send(text)
      .expect((res) => expect(res.status).not.toBe(200));
    const huge = { leaseId: job.leaseId, changeSet: { summary: "x".repeat(2_100_000), files } };
    await asWorker(app, `/internal/jobs/${job.jobId}/change-set`, huge).expect(413);
    // Other routes keep the small limit.
    await asWorker(app, `/internal/jobs/${job.jobId}/events`, {
      leaseId: job.leaseId,
      events: [{ seq: 1, type: "log", payload: { text: "x".repeat(200_000) } }],
    }).expect(413);
  });
});
