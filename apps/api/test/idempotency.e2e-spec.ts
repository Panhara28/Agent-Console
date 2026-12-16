import { randomUUID } from "node:crypto";
import type { INestApplication } from "@nestjs/common";
import {
  IdempotencyInFlightErrorSchema,
  IdempotencyKeyReusedErrorSchema,
} from "@agent-console/shared";
import { LOCK_WAIT_TIMEOUT_SECONDS, PrismaService } from "../src/prisma/prisma.service";
import { IdempotencyProbeModule, probe } from "./fixtures/idempotency-probe.module";
import { createTestApp, postJson, signedInUser } from "./helpers";

describe("Idempotency-Key (e2e)", () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let user: { userId: string; cookie: string };
  const target = randomUUID();

  beforeAll(async () => {
    app = await createTestApp([IdempotencyProbeModule]);
    prisma = app.get(PrismaService);
  });

  beforeEach(async () => {
    user = await signedInUser(prisma, "operator");
    probe.applied = 0;
  });

  afterEach(async () => {
    probe.duringApply = () => Promise.resolve();
    await prisma.repository.deleteMany({ where: { owner: "idempotency-probe" } });
    await prisma.idempotencyKey.deleteMany({ where: { userId: user.userId } });
  });

  afterAll(async () => {
    await app.close();
  });

  interface SendOptions {
    key?: string;
    id?: string;
    cookie?: string;
  }
  const send = (body: object, { key, id = target, cookie = user.cookie }: SendOptions = {}) => {
    const path = `/idempotency-probe/${id}`;
    const req = postJson(app, path, body, cookie);
    return key === undefined ? req : req.set("Idempotency-Key", key);
  };

  const created = () => prisma.repository.count({ where: { owner: "idempotency-probe" } });
  const audited = (userId = user.userId) => prisma.auditLog.count({ where: { actorId: userId } });
  const keys = () => prisma.idempotencyKey.count({ where: { userId: user.userId } });

  it("replays the stored answer without applying the change or auditing again", async () => {
    const key = randomUUID();
    const first = await send({ name: "a", note: "n" }, { key }).expect(202);
    // Same key in another case, and the same fields in another order.
    const second = await send({ note: "n", name: "a" }, { key: key.toUpperCase() }).expect(202);

    expect(second.body).toEqual(first.body);
    expect(probe.applied).toBe(1);
    expect(await created()).toBe(1);
    expect(await audited()).toBe(1);
  });

  it("applies the change again for another key", async () => {
    await send({ name: "a" }, { key: randomUUID() }).expect(202);
    await send({ name: "a" }, { key: randomUUID() }).expect(202);
    expect(await created()).toBe(2);
  });

  it("answers 422 when the key comes back with another body or route parameter", async () => {
    const key = randomUUID();
    await send({ name: "a" }, { key }).expect(202);
    const otherBody = await send({ name: "b" }, { key }).expect(422);
    const otherTarget = await send({ name: "a" }, { key, id: randomUUID() }).expect(422);

    expect(IdempotencyKeyReusedErrorSchema.safeParse(otherBody.body).success).toBe(true);
    expect(IdempotencyKeyReusedErrorSchema.safeParse(otherTarget.body).success).toBe(true);
    expect(await created()).toBe(1);
  });

  it("keeps each user's keys apart", async () => {
    const key = randomUUID();
    const other = await signedInUser(prisma, "operator");
    const first = await send({ name: "a" }, { key }).expect(202);
    const second = await send({ name: "a" }, { key, cookie: other.cookie }).expect(202);
    expect((second.body as { id: string }).id).not.toBe((first.body as { id: string }).id);
    await prisma.idempotencyKey.deleteMany({ where: { userId: other.userId } });
  });

  it("requires a valid key, after the access check", async () => {
    await send({ name: "a" }).expect(400);
    await send({ name: "a" }, { key: "retry-1" }).expect(400);
    const viewer = await signedInUser(prisma, "viewer");
    await send({ name: "a" }, { cookie: viewer.cookie }).expect(403);
    expect(await created()).toBe(0);
  });

  it("stores nothing when the change fails, so a retry runs it", async () => {
    const key = randomUUID();
    await send({ name: "conflict" }, { key }).expect(409);
    probe.duringApply = () => Promise.reject(new Error("probe failure"));
    await send({ name: "a" }, { key }).expect(500);
    expect([await keys(), await created(), await audited()]).toEqual([0, 0, 0]);

    probe.duringApply = () => Promise.resolve();
    await send({ name: "a" }, { key }).expect(202);
    expect([await keys(), await created(), await audited()]).toEqual([1, 1, 1]);
  });

  it("doesn't replay to a user who has lost the role since", async () => {
    const key = randomUUID();
    await send({ name: "a" }, { key }).expect(202);
    await prisma.user.update({ where: { id: user.userId }, data: { role: "viewer" } });
    await send({ name: "a" }, { key }).expect(403);
  });

  it("frees the key once it has expired", async () => {
    const key = randomUUID();
    const first = await send({ name: "a" }, { key }).expect(202);
    await prisma.idempotencyKey.updateMany({
      where: { key },
      data: { expiresAt: new Date(Date.now() - 1000) },
    });
    const second = await send({ name: "b" }, { key }).expect(202);
    expect((second.body as { id: string }).id).not.toBe((first.body as { id: string }).id);
    expect(await keys()).toBe(1);
  });

  it("applies simultaneous requests with the same key once", async () => {
    const key = randomUUID();
    const all = await Promise.all(Array.from({ length: 6 }, () => send({ name: "a" }, { key })));
    expect(all.map((res) => res.status)).toEqual(Array(6).fill(202));
    expect(new Set(all.map((res) => (res.body as { id: string }).id)).size).toBe(1);
    expect([await created(), await audited()]).toEqual([1, 1]);
  });

  /** Holds the first request inside its transaction until release() is called. */
  async function holdFirst(key: string, fail = false) {
    let entered!: () => void;
    const inside = new Promise<void>((resolve) => (entered = resolve));
    let release!: () => void;
    const released = new Promise<void>((resolve) => (release = resolve));
    probe.duringApply = async () => {
      probe.duringApply = () => Promise.resolve(); // only the first request waits
      entered();
      await released;
      if (fail) throw new Error("probe failure");
    };
    const first = send({ name: "a" }, { key }).then((res) => res);
    await inside;
    return { first, release };
  }

  it("answers 409 with Retry-After while the first request is still running", async () => {
    const key = randomUUID();
    const { first, release } = await holdFirst(key);
    const started = Date.now();
    let second: Awaited<ReturnType<typeof send>>;
    try {
      second = await send({ name: "a" }, { key });
    } finally {
      release();
    }
    expect(second.status).toBe(409);
    expect(second.headers["retry-after"]).toBe("2");
    expect(IdempotencyInFlightErrorSchema.safeParse(second.body).success).toBe(true);
    expect(Date.now() - started).toBeGreaterThanOrEqual(LOCK_WAIT_TIMEOUT_SECONDS * 1000 - 100);

    const firstRes = await first;
    expect(firstRes.status).toBe(202);
    const retry = await send({ name: "a" }, { key }).expect(202);
    expect(retry.body).toEqual(firstRes.body);
    expect([await created(), await audited()]).toEqual([1, 1]);
  }, 15_000);

  it("runs the waiting requests when the first one rolls back", async () => {
    const key = randomUUID();
    const { first, release } = await holdFirst(key, true);
    const waiting = [1, 2, 3].map(() => send({ name: "a" }, { key }).then((res) => res));
    await new Promise((resolve) => setTimeout(resolve, 500));
    release();

    expect((await first).status).toBe(500);
    const results = await Promise.all(waiting);
    expect(results.map((res) => res.status)).toEqual([202, 202, 202]);
    expect(new Set(results.map((res) => (res.body as { id: string }).id)).size).toBe(1);
    expect([await created(), await audited()]).toEqual([1, 1]);
  }, 15_000);
});
