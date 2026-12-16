import { randomUUID } from "node:crypto";
import type { INestApplication } from "@nestjs/common";
import { IDEMPOTENCY_KEY_HEADER, type Run, RunSchema } from "@agent-console/shared";
import { PrismaService } from "../src/prisma/prisma.service";
import type { FakeGitHub, FakeRepository } from "./fake-github";
import { asWorker, postJson, signedInUser } from "./helpers";

export const usage = { turns: 3, inputTokens: 100, outputTokens: 20, costUsd: 0.1234 };
export const aFinding = {
  severity: "high",
  category: "injection",
  file: "src/a.ts",
  line: 7,
  title: "SQL built from input",
  exploitScenario: "<img src=x onerror=alert(1)>",
  fix: "Use parameters",
};
export const log = (seq: number, text = "hello") => ({
  seq,
  type: "log",
  payload: { source: "agent", text },
});
export const finding = (seq: number, over: object = {}) => ({
  seq,
  type: "finding",
  payload: { ...aFinding, ...over },
});
export const succeeded = (seq: number) => ({
  seq,
  type: "job_finished",
  payload: { outcome: "succeeded", usage },
});

export function requestReview(
  app: INestApplication,
  repositoryId: string,
  cookie?: string,
  key: string = randomUUID(),
) {
  return postJson(app, `/repositories/${repositoryId}/security-reviews`, {}, cookie).set(
    IDEMPOTENCY_KEY_HEADER,
    key,
  );
}

/** A repository that GitHub and the database agree on. */
export async function storedRepository(
  app: INestApplication,
  github: FakeGitHub,
): Promise<FakeRepository & { dbId: string }> {
  const repository = github.add();
  const { id: dbId } = await app.get(PrismaService).repository.create({
    data: {
      githubRepoId: repository.id,
      installationId: repository.installation?.id ?? 0,
      owner: repository.owner,
      name: repository.name,
      defaultBranch: repository.defaultBranch,
    },
    select: { id: true },
  });
  return { ...repository, dbId };
}

export interface QueuedJob {
  run: Run;
  jobId: string;
  repository: FakeRepository & { dbId: string };
}

/** A review requested through the API by a new operator. */
export async function queuedJob(app: INestApplication, github: FakeGitHub): Promise<QueuedJob> {
  const prisma = app.get(PrismaService);
  const repository = await storedRepository(app, github);
  const { cookie } = await signedInUser(prisma, "operator");
  const res = await requestReview(app, repository.dbId, cookie).expect(202);
  const run = RunSchema.parse(res.body);
  const { id: jobId } = await prisma.job.findFirstOrThrow({
    where: { runId: run.id },
    select: { id: true },
  });
  return { run, jobId, repository };
}

export async function startedJob(
  app: INestApplication,
  github: FakeGitHub,
): Promise<QueuedJob & { leaseId: string }> {
  const job = await queuedJob(app, github);
  const res = await asWorker(app, `/internal/jobs/${job.jobId}/start`).expect(200);
  return { ...job, leaseId: (res.body as { leaseId: string }).leaseId };
}
