import type { INestApplication } from "@nestjs/common";
import { PrismaService } from "../src/prisma/prisma.service";
import {
  connectRepository,
  type ConnectedRepository,
  fixture,
  from,
  type Payload,
  sendWebhook,
} from "./github-webhooks";
import { createTestApp } from "./helpers";

describe("workflow_run and check_suite webhooks (e2e)", () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let repo: ConnectedRepository;

  beforeAll(async () => {
    app = await createTestApp();
    prisma = app.get(PrismaService);
  });
  beforeEach(async () => {
    repo = await connectRepository(prisma);
  });
  afterAll(async () => {
    await app.close();
  });

  const stored = () => prisma.ciCheck.findMany({ where: { repositoryId: repo.id } });
  const run = async (name: string, change: Payload = {}) => {
    const payload = from(repo, fixture(`workflow_run.${name}`));
    Object.assign(payload.workflow_run as Payload, change);
    const res = await sendWebhook(app, "workflow_run", payload).expect(200);
    expect(res.body).toEqual({ status: "processed" });
  };

  it("follows a workflow run from requested to completed, before any pull request exists", async () => {
    await run("requested");
    expect(await stored()).toEqual([
      expect.objectContaining({
        source: "workflow_run",
        externalId: 289782451n,
        producerId: 2823525n,
        event: "repository_dispatch",
        name: "Workflow 2823525", // the real payload has an empty name
        headSha: "3484a3fb816e0859fd6e1cea078d76385ff50625",
        status: "queued",
        conclusion: null,
        runAttempt: 1,
      }),
    ]);
    await run("completed", { name: "CI" });
    expect(await stored()).toMatchObject([
      { name: "CI", status: "completed", conclusion: "success" },
    ]);
  });

  it("ignores a late event, and starts over for a re-run", async () => {
    await run("completed", { conclusion: "failure" });
    await run("requested");
    expect(await stored()).toMatchObject([{ status: "completed", conclusion: "failure" }]);
    await run("requested", { run_attempt: 2 });
    expect(await stored()).toMatchObject([{ status: "queued", conclusion: null, runAttempt: 2 }]);
    // A redelivery-like event of attempt 1 with a newer time still loses.
    await run("completed", { updated_at: "2030-01-01T00:00:00Z" });
    expect(await stored()).toMatchObject([{ status: "queued", runAttempt: 2 }]);
  });

  it("stores a completed check suite from another CI app", async () => {
    const payload = from(repo, fixture("check_suite.completed"));
    await sendWebhook(app, "check_suite", payload).expect(200);
    expect(await stored()).toEqual([
      expect.objectContaining({
        source: "check_suite",
        externalId: 118578147n,
        producerId: 29310n,
        event: null,
        name: "octocoders-linter",
        headSha: "ec26c3e57ca3a959ca5aad62de7213c562f8c821",
        status: "completed",
        conclusion: "success",
      }),
    ]);
  });

  it("skips GitHub Actions suites and suites without an app", async () => {
    const noApp = from(repo, fixture("check_suite.completed"));
    noApp.check_suite.app = null;
    for (const payload of [from(repo, fixture("check_suite.completed.github-actions")), noApp]) {
      const res = await sendWebhook(app, "check_suite", payload).expect(200);
      expect(res.body).toEqual({ status: "ignored" });
    }
    expect(await stored()).toEqual([]);
  });
});
