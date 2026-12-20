import { createRequire } from "node:module";
import { resolve } from "node:path";
import { expect, request } from "@playwright/test";

/** The worker gets the job id from the queue; the tests read it from the test database. */
async function jobIdOf(runId: string): Promise<string> {
  const load = createRequire(resolve(__dirname, "../../api/package.json"));
  const { PrismaService } = load("./dist/prisma/prisma.service.js");
  const prisma = new PrismaService(process.env.DATABASE_URL);
  const job = await prisma.job.findFirstOrThrow({ where: { runId }, select: { id: true } });
  await prisma.$disconnect();
  return job.id;
}

/** The run of the explanation that was asked for about the first finding of a review. */
export async function explainRunOf(reviewRunId: string): Promise<string> {
  const load = createRequire(resolve(__dirname, "../../api/package.json"));
  const { PrismaService } = load("./dist/prisma/prisma.service.js");
  const prisma = new PrismaService(process.env.DATABASE_URL);
  const finding = await prisma.finding.findFirstOrThrow({
    where: { runId: reviewRunId },
    select: { id: true },
  });
  const run = await prisma.run.findFirstOrThrow({
    where: { findingId: finding.id },
    select: { id: true },
  });
  await prisma.$disconnect();
  return run.id;
}

/** The run of the plan that was asked for about the first finding of a review. */
export async function planRunOf(reviewRunId: string): Promise<string> {
  const load = createRequire(resolve(__dirname, "../../api/package.json"));
  const { PrismaService } = load("./dist/prisma/prisma.service.js");
  const prisma = new PrismaService(process.env.DATABASE_URL);
  const finding = await prisma.finding.findFirstOrThrow({
    where: { runId: reviewRunId },
    select: { id: true },
  });
  const run = await prisma.run.findFirstOrThrow({
    where: { findingId: finding.id, type: "plan_fix" },
    orderBy: { id: "desc" },
    select: { id: true },
  });
  await prisma.$disconnect();
  return run.id;
}

/** Plays the worker: starts a run's job and reports events, through the API's internal routes. */
export async function startJob(runId: string, options: { source?: boolean } = {}) {
  const api = await request.newContext({
    baseURL: process.env.E2E_API_URL,
    extraHTTPHeaders: { Authorization: `Bearer ${process.env.E2E_WORKER_TOKEN}` },
  });
  const jobId = await jobIdOf(runId);
  const started = await api.post(`/internal/jobs/${jobId}/start`, { data: {} });
  expect(started.status()).toBe(200);
  const { leaseId } = (await started.json()) as { leaseId: string };
  // A review records the commit it read when the worker asks for the source. Explaining needs it.
  if (options.source) {
    const source = await api.post(`/internal/jobs/${jobId}/source-token`, { data: { leaseId } });
    expect(source.status()).toBe(200);
  }
  return async (events: object[]) => {
    const response = await api.post(`/internal/jobs/${jobId}/events`, {
      data: { leaseId, events },
    });
    expect(response.status()).toBe(200);
  };
}
