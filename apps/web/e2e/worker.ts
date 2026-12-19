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

/** Plays the worker: starts a run's job and reports events, through the API's internal routes. */
export async function startJob(runId: string) {
  const api = await request.newContext({
    baseURL: process.env.E2E_API_URL,
    extraHTTPHeaders: { Authorization: `Bearer ${process.env.E2E_WORKER_TOKEN}` },
  });
  const jobId = await jobIdOf(runId);
  const started = await api.post(`/internal/jobs/${jobId}/start`, { data: {} });
  expect(started.status()).toBe(200);
  const { leaseId } = (await started.json()) as { leaseId: string };
  return async (events: object[]) => {
    const response = await api.post(`/internal/jobs/${jobId}/events`, {
      data: { leaseId, events },
    });
    expect(response.status()).toBe(200);
  };
}
