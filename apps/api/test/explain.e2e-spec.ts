import { randomUUID } from "node:crypto";
import type { INestApplication } from "@nestjs/common";
import {
  EXPLANATION_ALREADY_ACTIVE,
  FindingExplanationResponseSchema,
  IDEMPOTENCY_KEY_HEADER,
  type Role,
  RunSchema,
  SourceTokenResponseSchema,
  StartJobResponseSchema,
} from "@agent-console/shared";
import request from "supertest";
import { PrismaService } from "../src/prisma/prisma.service";
import { FakeGitHub } from "./fake-github";
import { asWorker, createTestApp, postJson, signedInUser } from "./helpers";
import { aFinding, finding, startedJob, succeeded, usage } from "./jobs";

describe("explaining a finding (e2e)", () => {
  let app: INestApplication;
  let prisma: PrismaService;
  const github = new FakeGitHub("ghs_explain");

  beforeAll(async () => {
    app = await createTestApp([], { githubFetch: github.fetch });
    prisma = app.get(PrismaService);
  });
  afterAll(() => app.close());

  const signedIn = async (role: Role) => signedInUser(prisma, role);
  const explain = (id: string, cookie: string, key: string = randomUUID()) =>
    postJson(app, `/findings/${id}/explain`, {}, cookie).set(IDEMPOTENCY_KEY_HEADER, key);
  const answerOf = async (id: string) => {
    const { cookie } = await signedIn("viewer");
    const res = await request(app.getHttpServer())
      .get(`/findings/${id}/explanation`)
      .set("Cookie", cookie)
      .expect(200);
    return FindingExplanationResponseSchema.parse(res.body);
  };
  const report = (job: { jobId: string; leaseId: string }, events: object[]) =>
    asWorker(app, `/internal/jobs/${job.jobId}/events`, { leaseId: job.leaseId, events });
  const answered = (explanation?: object) => ({
    seq: 1,
    type: "job_finished",
    payload: { outcome: "succeeded", usage, ...(explanation ? { explanation } : {}) },
  });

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
    return { id, commitSha, repository: job.repository };
  }

  /** An explanation requested and started. */
  async function explaining(findingId: string) {
    const { cookie } = await signedIn("operator");
    const run = RunSchema.parse((await explain(findingId, cookie).expect(202)).body);
    const job = await prisma.job.findFirstOrThrow({
      where: { runId: run.id },
      select: { id: true },
    });
    const res = await asWorker(app, `/internal/jobs/${job.id}/start`).expect(200);
    const started = StartJobResponseSchema.parse(res.body);
    return { run, started, jobId: job.id, leaseId: started.leaseId };
  }

  it("queues a run with the finding, its own limits and the reviewed commit", async () => {
    const target = await reviewedFinding();
    // The branch moves on after the review.
    target.repository.headSha = "f".repeat(40);

    const job = await explaining(target.id);
    expect(job.run).toMatchObject({
      type: "explain_finding",
      findingId: target.id,
      commitSha: target.commitSha,
    });
    expect(job.started.limits).toEqual({ maxTurns: 20, maxCostUsd: 1, timeLimitSeconds: 600 });
    expect(job.started.finding).toEqual(aFinding);

    const token = await asWorker(app, `/internal/jobs/${job.jobId}/source-token`, {
      leaseId: job.leaseId,
    }).expect(200);
    expect(SourceTokenResponseSchema.parse(token.body).commitSha).toBe(target.commitSha);
  });

  it("stores the answer when the job succeeds", async () => {
    const { id } = await reviewedFinding();
    const job = await explaining(id);
    expect(await answerOf(id)).toEqual({
      explanation: null,
      run: { id: job.run.id, status: "running" },
    });

    const answer = { exploitable: "no", text: "<b>The input is checked first.</b>" };
    await report(job, [answered(answer)]).expect(200);
    expect(await answerOf(id)).toMatchObject({
      explanation: { ...answer, runId: job.run.id },
      run: { status: "succeeded" },
    });
    // Only in its own table, not in the run's events.
    const event = await prisma.jobEvent.findFirstOrThrow({ where: { jobId: job.jobId } });
    expect(JSON.stringify(event.payload)).not.toContain("checked first");
  });

  it("fails a job that answers nothing, and takes no findings from it", async () => {
    const { id } = await reviewedFinding();
    const job = await explaining(id);
    await report(job, [finding(1)]).expect(400);
    await report(job, [answered()]).expect(200);
    expect(await answerOf(id)).toMatchObject({ explanation: null, run: { status: "failed" } });
    expect(await prisma.finding.count({ where: { runId: job.run.id } })).toBe(0);
  });

  it("is refused to viewers, and runs one at a time per finding", async () => {
    const { id } = await reviewedFinding();
    await explain(id, (await signedIn("viewer")).cookie).expect(403);
    const { cookie } = await signedIn("operator");
    const key = randomUUID();
    const first = await explain(id, cookie, key).expect(202);
    const replay = await explain(id, cookie, key).expect(202);
    expect(replay.body).toEqual(first.body);
    const second = await explain(id, cookie).expect(409);
    expect(second.body).toMatchObject({ code: EXPLANATION_ALREADY_ACTIVE });
    expect(await prisma.run.count({ where: { findingId: id } })).toBe(1);
  });

  it("answers 404 for an unknown finding and 409 for a disabled repository", async () => {
    const { cookie } = await signedIn("operator");
    await explain(randomUUID(), cookie).expect(404);
    const target = await reviewedFinding();
    await prisma.repository.update({
      where: { id: target.repository.dbId },
      data: { disabledAt: new Date() },
    });
    await explain(target.id, cookie).expect(409);
  });
});
