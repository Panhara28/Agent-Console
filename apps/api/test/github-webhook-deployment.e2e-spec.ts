import type { INestApplication } from "@nestjs/common";
import { PrismaService } from "../src/prisma/prisma.service";
import { connectRepository, fixture, from, type Payload, sendWebhook } from "./github-webhooks";
import { createTestApp } from "./helpers";

describe("deployment_status webhooks (e2e)", () => {
  let app: INestApplication;
  let prisma: PrismaService;

  beforeAll(async () => {
    app = await createTestApp();
    prisma = app.get(PrismaService);
  });
  afterAll(async () => {
    await app.close();
  });

  it("keeps the latest status of a deployment, whatever order the events arrive in", async () => {
    const repo = await connectRepository(prisma);
    const stored = () => prisma.deployment.findMany({ where: { repositoryId: repo.id } });
    const send = async (change: Payload = {}) => {
      const payload = from(repo, fixture("deployment_status.created"));
      Object.assign(payload.deployment_status as Payload, change);
      const res = await sendWebhook(app, "deployment_status", payload).expect(200);
      expect(res.body).toEqual({ status: "processed" });
    };

    await send();
    expect(await stored()).toEqual([
      expect.objectContaining({
        githubDeploymentId: 145988746n,
        environment: "production",
        ref: "master",
        sha: "f95f852bd8fca8fcc58a9a2d6c842781e32a215e",
        state: "success",
        latestStatusId: 209916254n,
        statusAt: new Date("2019-05-15T15:20:55Z"),
      }),
    ]);
    await send({ id: 209916253, state: "in_progress" }); // same second, sent earlier
    expect(await stored()).toMatchObject([{ state: "success" }]);
    await send({ id: 209916255, state: "inactive" });
    expect(await stored()).toMatchObject([{ state: "inactive", latestStatusId: 209916255n }]);
  });
});
