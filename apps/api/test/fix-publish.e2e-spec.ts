import { randomUUID } from "node:crypto";
import type { INestApplication } from "@nestjs/common";
import {
  FindingFixResponseSchema,
  IDEMPOTENCY_KEY_HEADER,
  RunFixResponseSchema,
  RunSchema,
  StartJobResponseSchema,
} from "@agent-console/shared";
import request from "supertest";
import { FixPublisher } from "../src/jobs/fix-publisher";
import { JobSweeper } from "../src/jobs/job-sweeper.service";
import { PrismaService } from "../src/prisma/prisma.service";
import { FakeGitHub, json } from "./fake-github";
import { fixture, from, type Payload, sendWebhook } from "./github-webhooks";
import { asWorker, createTestApp, postJson, signedInUser } from "./helpers";
import { finding, startedJob, succeeded, usage } from "./jobs";

const aPlan = {
  summary: "Use a parameterised query",
  text: "Change a.ts.",
  files: ["a.ts", "src/new.ts"],
};
const aChange = {
  summary: "Parameterised the query",
  files: [
    { path: "src/new.ts", action: "create", mode: "100644", content: "export const q = 1;\n" },
    { path: "README.fix.md", action: "create", mode: "100644", content: "Fixed.\n" },
  ],
};
const finished = { seq: 1, type: "job_finished", payload: { outcome: "succeeded", usage } };

describe("publishing an approved change (e2e)", () => {
  let app: INestApplication;
  let prisma: PrismaService;
  const github = new FakeGitHub("ghs_fix_publish");

  beforeAll(async () => {
    app = await createTestApp([], { githubFetch: github.fetch });
    prisma = app.get(PrismaService);
  });
  afterAll(async () => {
    await app.get(FixPublisher).idle();
    await app.close();
  });
  afterEach(() => {
    github.intercept = undefined;
    github.loseAnswerOf = undefined;
    jest.restoreAllMocks();
  });

  const report = (job: { jobId: string; leaseId: string }, events: object[]) =>
    asWorker(app, `/internal/jobs/${job.jobId}/events`, { leaseId: job.leaseId, events });
  const statusOf = async (id: string) =>
    (await prisma.finding.findUniqueOrThrow({ where: { id }, select: { status: true } })).status;
  const writeCalls = () =>
    github.calls.filter((call) => /^(POST|PUT|PATCH|DELETE)/.test(call) && !call.includes("token"));

  /** An implement job that is running, with its plan approved. */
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
    await report(await start(planRun.id), [
      { seq: 1, type: "job_finished", payload: { outcome: "succeeded", usage, plan: aPlan } },
    ]).expect(200);
    const approver = await signedInUser(prisma, "approver");
    const approved = RunFixResponseSchema.parse(
      (await postJson(app, `/runs/${planRun.id}/fix/approve`, {}, approver.cookie).expect(200))
        .body,
    );
    const implementRunId = approved.implementRunId ?? "";
    const job = await start(implementRunId);
    return { findingId, planRun, implementRunId, job, repository: review.repository };
  }

  const published = async (job: { jobId: string; leaseId: string }) => {
    await asWorker(app, `/internal/jobs/${job.jobId}/change-set`, {
      leaseId: job.leaseId,
      changeSet: aChange,
    }).expect(200);
    await report(job, [finished]).expect(200);
    await app.get(FixPublisher).idle();
  };

  const pullEvent = (
    repository: { dbId: string; id: number; installation: { id: number } | null },
    branch: string,
    over: { number: number; state: "open" | "closed"; merged: boolean; updated: string },
  ): Payload => {
    const payload = from(
      {
        id: repository.dbId,
        githubRepoId: repository.id,
        installationId: repository.installation?.id ?? 0,
      },
      fixture("pull_request.closed"),
    );
    payload.action = over.state === "open" ? "opened" : "closed";
    const pr = payload.pull_request as Payload;
    pr.number = over.number;
    pr.state = over.state;
    pr.merged = over.merged;
    pr.updated_at = over.updated;
    pr.head = { ref: branch, sha: "a".repeat(40), repo: { id: repository.id } };
    return payload;
  };

  it("pushes a branch and opens a draft pull request from ids and fixed words only", async () => {
    const { findingId, implementRunId, job, repository } = await implementing();
    await published(job);

    const row = await prisma.fixChange.findUniqueOrThrow({ where: { runId: implementRunId } });
    expect(row).toMatchObject({ pullRequestNumber: 1, publishError: null, content: null });
    expect(row.commitSha).toMatch(/^[0-9a-f]{40}$/);
    const run = await prisma.run.findUniqueOrThrow({ where: { id: implementRunId } });
    expect(run).toMatchObject({ status: "succeeded", stage: "pull_request" });
    expect(await statusOf(findingId)).toBe("fixing");

    const written = github.repositoryOf(repository.id)?.written;
    expect(written?.refs.get(`refs/heads/agent-console/fix-${implementRunId}`)).toBe(row.commitSha);
    expect(written?.pulls).toEqual([
      expect.objectContaining({
        head: `agent-console/fix-${implementRunId}`,
        base: "main",
        draft: true,
      }),
    ]);
    const text = JSON.stringify([written?.pulls, written?.commits.map((c) => c.message)]);
    // Neither the finding's title nor the plan reach GitHub's text fields.
    for (const secret of ["SQL built", "parameterised", "Change a.ts", "onerror"]) {
      expect(text).not.toContain(secret);
    }
    expect(text).toContain(findingId);
    const commit = written?.commits[0];
    expect(commit?.parents).toEqual([run.commitSha]);
    expect(written?.snapshots.get(commit?.sha ?? "")?.["src/new.ts"]?.content).toBe(
      "export const q = 1;\n",
    );
    // Only the calls that make a branch and a draft pull request, and one revoke.
    expect(writeCalls().map((call) => call.replace(/\/repos\/[^/]+\/[^/]+/, ""))).toEqual([
      "POST /git/blobs",
      "POST /git/blobs",
      "POST /git/trees",
      "POST /git/commits",
      "POST /git/refs",
      "POST /pulls",
    ]);
    expect(github.calls.filter((call) => call.startsWith("DELETE"))).not.toHaveLength(0);
    const audits = await prisma.auditLog.findMany({
      where: {
        targetId: implementRunId,
        action: { in: ["fix.pushed", "fix.pull_request_opened"] },
      },
    });
    expect(audits.map((audit) => audit.action).sort()).toEqual([
      "fix.pull_request_opened",
      "fix.pushed",
    ]);
  });

  it("shows the change, flags files the plan didn't list, and reports the pull request", async () => {
    const { findingId, planRun, implementRunId, job, repository } = await implementing();
    const viewer = await signedInUser(prisma, "viewer");
    const asView = (path: string) =>
      request(app.getHttpServer()).get(path).set("Cookie", viewer.cookie).expect(200);
    // Nothing yet: the worker hasn't sent a change.
    expect(RunFixResponseSchema.parse((await asView(`/runs/${planRun.id}/fix`)).body).change).toBe(
      null,
    );

    await published(job);
    const seen = FindingFixResponseSchema.parse((await asView(`/findings/${findingId}/fix`)).body);
    const owner = await prisma.repository.findUniqueOrThrow({
      where: { id: repository.dbId },
      select: { owner: true, name: true },
    });
    expect(seen.change).toEqual({
      summary: "Parameterised the query",
      // The plan listed src/new.ts, not README.fix.md (and an exact match: case counts).
      files: [
        { path: "src/new.ts", action: "create", bytes: 20, unlisted: false },
        { path: "README.fix.md", action: "create", bytes: 7, unlisted: true },
      ],
      publishError: null,
      pullRequest: {
        number: 1,
        url: `https://github.com/${owner.owner}/${owner.name}/pull/1`,
        state: "open",
        draft: true,
        ciStatus: "none",
        headChanged: false,
      },
    });
    const byRun = RunFixResponseSchema.parse((await asView(`/runs/${planRun.id}/fix`)).body);
    expect(byRun.change).toEqual(seen.change);
    // No text of a file is ever returned.
    expect(JSON.stringify(seen)).not.toContain("export const q");

    // A commit pushed to the branch is noticed, and the CI status follows the head commit.
    await prisma.pullRequest.create({
      data: {
        repositoryId: repository.dbId,
        number: 1,
        title: "Fix",
        state: "open",
        draft: true,
        headRef: `agent-console/fix-${implementRunId}`,
        headSha: "b".repeat(40),
        baseRef: "main",
        githubUpdatedAt: new Date(),
      },
    });
    await prisma.ciCheck.create({
      data: {
        repositoryId: repository.dbId,
        source: "workflow_run",
        externalId: BigInt(Date.now()),
        producerId: 1n,
        event: "pull_request",
        name: "ci",
        headSha: "b".repeat(40),
        status: "completed",
        conclusion: "failure",
        githubUpdatedAt: new Date(),
      },
    });
    const later = FindingFixResponseSchema.parse((await asView(`/findings/${findingId}/fix`)).body);
    expect(later.change?.pullRequest).toMatchObject({ headChanged: true, ciStatus: "failure" });
  });

  it("links the pull request and closes the finding when it is merged", async () => {
    const { findingId, implementRunId, job, repository } = await implementing();
    await published(job);
    const branch = `agent-console/fix-${implementRunId}`;
    await sendWebhook(
      app,
      "pull_request",
      pullEvent(repository, branch, {
        number: 1,
        state: "open",
        merged: false,
        updated: "2030-01-01T00:00:00Z",
      }),
    ).expect(200);
    const stored = await prisma.pullRequest.findFirstOrThrow({
      where: { repositoryId: repository.dbId, number: 1 },
    });
    expect(stored.runId).toBe(implementRunId);
    expect(await statusOf(findingId)).toBe("fixing");

    await sendWebhook(
      app,
      "pull_request",
      pullEvent(repository, branch, {
        number: 1,
        state: "closed",
        merged: true,
        updated: "2030-01-02T00:00:00Z",
      }),
    ).expect(200);
    expect(await statusOf(findingId)).toBe("fixed");
    const audit = await prisma.auditLog.findFirstOrThrow({
      where: { action: "finding.status_changed", targetId: findingId },
      orderBy: { id: "desc" },
    });
    expect(audit.metadata).toMatchObject({ to: "fixed", reason: "pull_request_merged" });
  });

  it("gives the finding back when the pull request is closed without a merge", async () => {
    const { findingId, implementRunId, job, repository } = await implementing();
    await published(job);
    await sendWebhook(
      app,
      "pull_request",
      pullEvent(repository, `agent-console/fix-${implementRunId}`, {
        number: 1,
        state: "closed",
        merged: false,
        updated: "2030-01-02T00:00:00Z",
      }),
    ).expect(200);
    expect(await statusOf(findingId)).toBe("open");
  });

  it("does not give the finding back again when a closed pull request is edited later", async () => {
    const { findingId, implementRunId, job, repository } = await implementing();
    await published(job);
    const branch = `agent-console/fix-${implementRunId}`;
    const closed = (updated: string) =>
      pullEvent(repository, branch, { number: 1, state: "closed", merged: false, updated });
    await sendWebhook(app, "pull_request", closed("2030-01-02T00:00:00Z")).expect(200);
    expect(await statusOf(findingId)).toBe("open");
    // A new fix is started for the same finding, and then the old pull request is edited.
    await prisma.finding.update({ where: { id: findingId }, data: { status: "fixing" } });
    await sendWebhook(app, "pull_request", closed("2030-01-03T00:00:00Z")).expect(200);
    expect(await statusOf(findingId)).toBe("fixing");
  });

  it("notes a merge whose head isn't the commit we pushed", async () => {
    const { findingId, implementRunId, job, repository } = await implementing();
    await published(job);
    const merged = pullEvent(repository, `agent-console/fix-${implementRunId}`, {
      number: 1,
      state: "closed",
      merged: true,
      updated: "2030-01-02T00:00:00Z",
    });
    (merged.pull_request as Payload).head.sha = "b".repeat(40);
    await sendWebhook(app, "pull_request", merged).expect(200);
    expect(await statusOf(findingId)).toBe("fixed");
    const audit = await prisma.auditLog.findFirstOrThrow({
      where: { action: "finding.status_changed", targetId: findingId },
      orderBy: { id: "desc" },
    });
    expect(audit.metadata).toMatchObject({ reason: "pull_request_merged", headChanged: true });
  });

  it("finds the pull request when GitHub opened it but the answer was lost", async () => {
    const { findingId, implementRunId, job, repository } = await implementing();
    github.loseAnswerOf = (made) => made.startsWith("POST /repos") && made.endsWith("/pulls");
    await published(job);
    expect(github.loseAnswerOf).toBeUndefined();
    const row = await prisma.fixChange.findUniqueOrThrow({ where: { runId: implementRunId } });
    expect(row).toMatchObject({ pullRequestNumber: 1, publishError: null });
    expect(await statusOf(findingId)).toBe("fixing");
    expect(github.repositoryOf(repository.id)?.written?.pulls).toHaveLength(1);
  });

  it("ignores a pull request that only borrows the branch name", async () => {
    const { findingId, implementRunId, job, repository } = await implementing();
    await published(job);
    const branch = `agent-console/fix-${implementRunId}`;
    // Not the number we opened, a fork's branch, and another branch with the same text in it.
    await sendWebhook(
      app,
      "pull_request",
      pullEvent(repository, branch, {
        number: 99,
        state: "closed",
        merged: true,
        updated: "2030-01-02T00:00:00Z",
      }),
    ).expect(200);
    const fork = pullEvent(repository, branch, {
      number: 1,
      state: "closed",
      merged: true,
      updated: "2030-01-03T00:00:00Z",
    });
    (fork.pull_request as Payload).head.repo = { id: repository.id + 1 };
    await sendWebhook(app, "pull_request", fork).expect(200);
    expect(await statusOf(findingId)).toBe("fixing");
    const linked = await prisma.pullRequest.findMany({
      where: { repositoryId: repository.dbId, runId: implementRunId },
    });
    expect(linked).toEqual([]);
  });

  it.each([
    ["the branch exists", "POST /git/refs", 422, "Reference already exists", "branch_exists"],
    [
      "drafts aren't supported",
      "POST /pulls",
      422,
      "Draft pull requests are not supported",
      "draft_unsupported",
    ],
    ["GitHub refuses", "POST /git/commits", 403, "Forbidden", "github_refused"],
  ])(
    "fails the run and gives the finding back when %s",
    async (_name, call, status, message, error) => {
      const { findingId, implementRunId, job } = await implementing();
      github.intercept = (made) =>
        made.startsWith("POST /repos") && made.endsWith(call.slice("POST ".length))
          ? json(status, { message })
          : undefined;
      await published(job);
      github.intercept = undefined;
      const row = await prisma.fixChange.findUniqueOrThrow({ where: { runId: implementRunId } });
      expect(row).toMatchObject({ publishError: error, content: null });
      const run = await prisma.run.findUniqueOrThrow({
        where: { id: implementRunId },
        include: { jobs: true },
      });
      expect(run.status).toBe("failed");
      expect(run.jobs[0]).toMatchObject({ status: "failed", failureReason: "publish_failed" });
      expect(await statusOf(findingId)).toBe("open");
      const audit = await prisma.auditLog.findFirstOrThrow({
        where: { action: "fix.publish_failed", targetId: implementRunId },
      });
      expect(audit.metadata).toMatchObject({ error });
      expect(JSON.stringify(audit.metadata)).not.toContain(message);
    },
  );

  it("keeps the finding while a pull request that isn't a draft is open, and follows it", async () => {
    const { findingId, implementRunId, job, repository } = await implementing();
    const branch = `agent-console/fix-${implementRunId}`;
    github.intercept = (made) =>
      made.startsWith("POST /repos") && made.endsWith("/pulls")
        ? json(201, {
            number: 7,
            html_url: "https://github.com/octo/hello/pull/7",
            draft: false,
            head: { ref: branch },
          })
        : undefined;
    await published(job);
    github.intercept = undefined;
    expect(
      await prisma.fixChange.findUniqueOrThrow({ where: { runId: implementRunId } }),
    ).toMatchObject({ publishError: "github_refused", pullRequestNumber: 7 });
    const audit = await prisma.auditLog.findFirstOrThrow({
      where: { action: "fix.publish_failed", targetId: implementRunId },
    });
    expect(audit.metadata).toMatchObject({ pullRequestNumber: 7 });
    // A person has to deal with that pull request: the finding isn't offered for another fix.
    expect(await statusOf(findingId)).toBe("fixing");
    await sendWebhook(
      app,
      "pull_request",
      pullEvent(repository, branch, {
        number: 7,
        state: "closed",
        merged: false,
        updated: "2030-01-02T00:00:00Z",
      }),
    ).expect(200);
    expect(await statusOf(findingId)).toBe("open");
  });

  it("publishes nothing when the plan is no longer approved", async () => {
    const { findingId, planRun, implementRunId, job } = await implementing();
    await asWorker(app, `/internal/jobs/${job.jobId}/change-set`, {
      leaseId: job.leaseId,
      changeSet: aChange,
    }).expect(200);
    await prisma.approval.update({
      where: { runId_stage: { runId: planRun.id, stage: "plan" } },
      data: { decision: "rejected" },
    });
    const before = github.calls.length;
    await report(job, [finished]).expect(200);
    await app.get(FixPublisher).idle();
    expect(github.calls.slice(before).filter((call) => call.includes("/git/"))).toEqual([]);
    expect(
      await prisma.fixChange.findUniqueOrThrow({ where: { runId: implementRunId } }),
    ).toMatchObject({ publishError: "not_approved", content: null });
    expect(await statusOf(findingId)).toBe("open");
  });

  it("never publishes the change of a job that failed, and drops its text", async () => {
    const { implementRunId, job } = await implementing();
    await asWorker(app, `/internal/jobs/${job.jobId}/change-set`, {
      leaseId: job.leaseId,
      changeSet: aChange,
    }).expect(200);
    const before = github.calls.length;
    await report(job, [
      {
        seq: 1,
        type: "job_finished",
        payload: { outcome: "failed", reason: "agent_error", usage },
      },
    ]).expect(200);
    await app.get(FixPublisher).idle();
    expect(github.calls.length).toBe(before);
    expect(
      await prisma.fixChange.findUniqueOrThrow({ where: { runId: implementRunId } }),
    ).toMatchObject({ content: null, commitSha: null, pullRequestNumber: null });
  });

  it("lets the sweeper publish a change that nobody started", async () => {
    const { findingId, implementRunId, job } = await implementing();
    jest.spyOn(FixPublisher.prototype, "schedule").mockImplementation(() => undefined);
    await published(job);
    jest.restoreAllMocks();
    expect(
      (await prisma.fixChange.findUniqueOrThrow({ where: { runId: implementRunId } })).publishedAt,
    ).toBeNull();
    await prisma.fixChange.update({
      where: { runId: implementRunId },
      data: { createdAt: new Date(Date.now() - 10 * 60_000) },
    });
    await app.get(JobSweeper).sweep();
    await app.get(FixPublisher).idle();
    expect(
      await prisma.fixChange.findUniqueOrThrow({ where: { runId: implementRunId } }),
    ).toMatchObject({ pullRequestNumber: 1, content: null });
    expect(await statusOf(findingId)).toBe("fixing");
  });

  it("lets the sweeper end a publish that never finished", async () => {
    const { findingId, implementRunId, job } = await implementing();
    jest.spyOn(FixPublisher.prototype, "schedule").mockImplementation(() => undefined);
    await published(job);
    jest.restoreAllMocks();
    await prisma.fixChange.update({
      where: { runId: implementRunId },
      data: { publishedAt: new Date(Date.now() - 20 * 60_000) },
    });
    await app.get(JobSweeper).sweep();
    await app.get(FixPublisher).idle();
    expect(
      await prisma.fixChange.findUniqueOrThrow({ where: { runId: implementRunId } }),
    ).toMatchObject({ publishError: "github_refused", content: null });
    expect(await statusOf(findingId)).toBe("open");
  });
});
