import { randomUUID } from "node:crypto";
import type { INestApplication } from "@nestjs/common";
import { AuditService } from "../src/audit/audit.service";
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

describe("pull_request webhooks and replay protection (e2e)", () => {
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
  afterEach(() => {
    jest.restoreAllMocks();
  });
  afterAll(async () => {
    await app.close();
  });

  const pull = (name: string, change: (pr: Payload) => void = () => undefined): Payload => {
    const payload = from(repo, fixture(`pull_request.${name}`));
    change(payload.pull_request as Payload);
    return payload;
  };
  const send = (payload: Payload, deliveryId?: string) =>
    sendWebhook(app, "pull_request", payload, { deliveryId });
  const stored = () => prisma.pullRequest.findMany({ where: { repositoryId: repo.id } });
  const auditRows = () =>
    prisma.auditLog.findMany({ where: { targetType: "repository", targetId: repo.id } });

  it("stores an opened pull request and audits the delivery", async () => {
    const deliveryId = randomUUID();
    const res = await send(pull("opened"), deliveryId).expect(200);
    expect(res.body).toEqual({ status: "processed" });
    expect(await stored()).toEqual([
      expect.objectContaining({
        number: 2,
        title: "Update the README with new information.",
        state: "open",
        draft: false,
        headRef: "changes",
        headSha: "ec26c3e57ca3a959ca5aad62de7213c562f8c821",
        headRepoGithubId: BigInt(repo.githubRepoId),
        baseRef: "master",
        githubUpdatedAt: new Date("2019-05-15T15:20:33Z"),
      }),
    ]);
    expect(await auditRows()).toEqual([
      expect.objectContaining({
        actorType: "system",
        actorId: "github",
        action: "github.webhook_processed",
        metadata: { event: "pull_request", action: "opened", delivery: deliveryId, applied: true },
      }),
    ]);
  });

  it("closes a pull request, and tells merged from closed", async () => {
    await send(pull("opened")).expect(200);
    await send(pull("closed")).expect(200);
    expect(await stored()).toMatchObject([{ state: "closed" }]);
    const merged = pull("closed", (pr) => {
      pr.merged = true;
      pr.updated_at = "2019-05-15T15:22:00Z";
    });
    await send(merged).expect(200);
    expect(await stored()).toMatchObject([{ state: "merged" }]);
  });

  it("never lets an older event roll the state back", async () => {
    await send(pull("closed")).expect(200);
    const res = await send(pull("opened")).expect(200);
    expect(res.body).toEqual({ status: "processed" });
    expect(await stored()).toMatchObject([{ state: "closed" }]);
    expect((await auditRows()).map((r) => (r.metadata as Payload).applied)).toEqual([true, false]);
  });

  it("records the head repository of a fork, and null for a deleted one", async () => {
    await send(pull("opened", (pr) => (pr.head.repo.id = 4242))).expect(200);
    expect(await stored()).toMatchObject([{ headRepoGithubId: 4242n }]);
    await send(pull("synchronize", (pr) => (pr.head.repo = null))).expect(200);
    expect(await stored()).toMatchObject([{ headRepoGithubId: null }]);
  });

  describe("replays", () => {
    it("the same delivery id is a duplicate, even with another body or letter case", async () => {
      const deliveryId = randomUUID();
      await send(pull("opened"), deliveryId).expect(200);
      for (const id of [deliveryId, deliveryId.toUpperCase()]) {
        const res = await send(pull("closed"), id).expect(200);
        expect(res.body).toEqual({ status: "duplicate" });
      }
      expect(await stored()).toMatchObject([{ state: "open" }]);
      expect(await auditRows()).toHaveLength(1);
    });

    it("the same body under a new delivery id is a duplicate", async () => {
      const payload = pull("opened");
      await send(payload).expect(200);
      const res = await send(payload).expect(200);
      expect(res.body).toEqual({ status: "duplicate" });
      expect(await auditRows()).toHaveLength(1);
    });

    it("processes exactly one of several identical deliveries sent at once", async () => {
      const payload = pull("opened");
      const results = await Promise.all(Array.from({ length: 6 }, () => send(payload)));
      expect(results.map((r) => r.status)).toEqual(Array(6).fill(200));
      const statuses = results.map((r) => (r.body as Payload).status as string).sort();
      expect(statuses).toEqual([...Array<string>(5).fill("duplicate"), "processed"]);
      expect(await stored()).toHaveLength(1);
      expect(await auditRows()).toHaveLength(1);
    });

    it("a delivery that failed leaves nothing behind and can be redelivered", async () => {
      const deliveryId = randomUUID();
      const payload = pull("opened");
      jest.spyOn(app.get(AuditService), "record").mockRejectedValueOnce(new Error("audit failed"));
      await send(payload, deliveryId).expect(500);
      expect(await stored()).toEqual([]);
      expect(await prisma.webhookDelivery.count({ where: { deliveryId } })).toBe(0);

      const res = await send(payload, deliveryId).expect(200);
      expect(res.body).toEqual({ status: "processed" });
      expect(await stored()).toHaveLength(1);
    });

    it("a body resent as another event changes nothing", async () => {
      await sendWebhook(app, "ping", pull("opened")).expect(200);
      expect(await stored()).toEqual([]);
    });
  });

  describe("ignored without storing anything", () => {
    const expectIgnored = async (payload: Payload) => {
      const deliveryId = randomUUID();
      const res = await send(payload, deliveryId).expect(200);
      expect(res.body).toEqual({ status: "ignored" });
      expect(await prisma.webhookDelivery.count({ where: { deliveryId } })).toBe(0);
      expect(await stored()).toEqual([]);
      expect(await auditRows()).toEqual([]);
    };

    it("an unknown repository", async () => {
      const payload = pull("opened");
      payload.repository.id = 2 ** 48;
      await expectIgnored(payload);
    });

    it("a known repository reported by another installation", async () => {
      const payload = pull("opened");
      payload.installation.id = repo.installationId + 1;
      await expectIgnored(payload);
    });

    it("a webhook that didn't come through the App", async () => {
      const payload = pull("opened");
      delete payload.installation;
      await expectIgnored(payload);
    });

    it("a disabled repository", async () => {
      repo = await connectRepository(prisma, { disabled: true });
      await expectIgnored(pull("opened"));
    });

    it("an action that changes nothing we store", async () => {
      await expectIgnored({ ...pull("opened"), action: "labeled" });
    });
  });

  it("refuses a signed payload of the wrong shape with 400 and stores nothing", async () => {
    for (const change of [
      (pr: Payload) => (pr.number = "2; DROP"),
      (pr: Payload) => (pr.head.sha = "canary-not-a-sha"),
      (pr: Payload) => (pr.head.ref = "x".repeat(256)),
      (pr: Payload) => (pr.updated_at = "yesterday"),
    ]) {
      const res = await send(pull("opened", change)).expect(400);
      expect(res.body.message).toBe("Malformed webhook payload");
      expect(res.text).not.toContain("canary");
    }
    expect(await stored()).toEqual([]);
  });

  it("cuts an over-long title instead of failing, without splitting an emoji", async () => {
    await send(pull("opened", (pr) => (pr.title = "🚀".repeat(600)))).expect(200);
    expect((await stored())[0]?.title).toBe("🚀".repeat(512));
  });
});
