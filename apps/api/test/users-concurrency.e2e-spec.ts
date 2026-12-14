import type { INestApplication } from "@nestjs/common";
import { randomUUID } from "node:crypto";
import type request from "supertest";
import { lockActiveAdmins } from "../src/users/admin-lock";
import { PrismaService } from "../src/prisma/prisma.service";
import { createTestApp, isolateActiveAdmins, postJson, sendJson, signedInUser } from "./helpers";

type Admin = { userId: string; cookie: string };

/**
 * With exactly two active admins, two admins acting on each other at the same moment must not
 * leave zero active admins. The admin lock makes one request win and the other refuse.
 * This file mutates which admins are active, so it needs --runInBand and a *_test database
 * (isolateActiveAdmins refuses to run otherwise).
 */
describe("concurrent admin changes keep one active admin (e2e)", () => {
  jest.setTimeout(120_000);
  const ROUNDS = 10;
  let app: INestApplication;
  let prisma: PrismaService;

  const demote = (actor: Admin, target: Admin) =>
    sendJson(app, "patch", `/users/${target.userId}/role`, { role: "viewer" }, actor.cookie);
  const disable = (actor: Admin, target: Admin) =>
    postJson(app, `/users/${target.userId}/disable`, {}, actor.cookie);

  beforeAll(async () => {
    app = await createTestApp();
    prisma = app.get(PrismaService);
  });

  afterAll(async () => {
    await app.close();
  });

  async function twoAdmins(): Promise<[Admin, Admin]> {
    const a = await signedInUser(prisma, "admin");
    const b = await signedInUser(prisma, "admin");
    await isolateActiveAdmins(prisma, [a.userId, b.userId]);
    return [a, b];
  }

  async function expectOneWinner(
    a: Admin,
    b: Admin,
    results: request.Response[],
    successAction: string[],
  ): Promise<void> {
    const statuses = results.map((r) => r.status).sort();
    // The loser is refused with 409 from the lock, or earlier by the access guard (403 role no
    // longer admin, 401 session revoked) if the winner had already committed.
    const winners = statuses.filter((s) => s === 200);
    expect(winners).toHaveLength(1);
    const loser = statuses.find((s) => s !== 200);
    expect([401, 403, 409]).toContain(loser);

    const active = await prisma.user.findMany({
      where: { id: { in: [a.userId, b.userId] }, role: "admin", disabledAt: null },
      select: { id: true },
    });
    expect(active).toHaveLength(1);
    const audit = await prisma.auditLog.count({
      where: { action: { in: successAction }, targetId: { in: [a.userId, b.userId] } },
    });
    expect(audit).toBe(1);
  }

  it(`A demotes B while B demotes A (x${ROUNDS})`, async () => {
    for (let i = 0; i < ROUNDS; i++) {
      const [a, b] = await twoAdmins();
      const results = await Promise.all([demote(a, b), demote(b, a)]);
      await expectOneWinner(a, b, results, ["user.role_changed"]);
    }
  });

  it(`A disables B while B disables A (x${ROUNDS})`, async () => {
    for (let i = 0; i < ROUNDS; i++) {
      const [a, b] = await twoAdmins();
      const results = await Promise.all([disable(a, b), disable(b, a)]);
      await expectOneWinner(a, b, results, ["user.disabled"]);
    }
  });

  it(`A demotes B while B disables A (x${ROUNDS})`, async () => {
    for (let i = 0; i < ROUNDS; i++) {
      const [a, b] = await twoAdmins();
      const results = await Promise.all([demote(a, b), disable(b, a)]);
      await expectOneWinner(a, b, results, ["user.role_changed", "user.disabled"]);
    }
  });

  describe("with the admin lock held by another transaction", () => {
    /** Holds the lock until `release()`, optionally changing rows before committing. */
    async function holdLock(
      whileHeld?: (
        tx: Parameters<Parameters<PrismaService["$transaction"]>[0]>[0],
      ) => Promise<void>,
    ) {
      let release!: () => void;
      const held = new Promise<void>((resolve) => (release = resolve));
      let locked!: () => void;
      const lockTaken = new Promise<void>((resolve) => (locked = resolve));
      const done = prisma.$transaction(
        async (tx) => {
          await lockActiveAdmins(tx);
          locked();
          await held;
          await whileHeld?.(tx);
        },
        { timeout: 20_000 },
      );
      await lockTaken;
      return { release, done };
    }

    async function waitsWhileHeld(response: request.Test): Promise<() => number | undefined> {
      let status: number | undefined;
      void response.then((res) => {
        status = res.status;
      });
      await new Promise((resolve) => setTimeout(resolve, 500));
      expect(status).toBeUndefined();
      return () => status;
    }

    it("a disable waits for the lock, then gets 409 when the other admin was removed meanwhile", async () => {
      const [a, b] = await twoAdmins();
      const { release, done } = await holdLock(async (tx) => {
        await tx.user.update({ where: { id: b.userId }, data: { disabledAt: new Date() } });
      });
      const response = disable(b, a);
      const statusOf = await waitsWhileHeld(response);
      release();
      await done;
      expect((await response).status).toBe(409);
      expect(statusOf()).toBe(409);
      const target = await prisma.user.findUnique({
        where: { id: a.userId },
        select: { disabledAt: true },
      });
      expect(target?.disabledAt).toBeNull();
      expect(
        await prisma.auditLog.count({ where: { action: "user.disabled", targetId: a.userId } }),
      ).toBe(0);
    });

    it("a create waits for the lock, then gets 403 when its admin was demoted meanwhile", async () => {
      const [a] = await twoAdmins();
      const email = `${randomUUID()}@example.test`;
      const { release, done } = await holdLock(async (tx) => {
        await tx.user.update({ where: { id: a.userId }, data: { role: "viewer" } });
      });
      const response = postJson(
        app,
        "/users",
        { email, role: "admin", password: `pw-${randomUUID()}` },
        a.cookie,
      );
      const statusOf = await waitsWhileHeld(response);
      release();
      await done;
      expect((await response).status).toBe(403);
      expect(statusOf()).toBe(403);
      expect(await prisma.user.count({ where: { email } })).toBe(0);
    });

    it("an enable waits for the lock, then gets 403 when its admin was disabled meanwhile", async () => {
      const [a] = await twoAdmins();
      const target = await signedInUser(prisma, "viewer", { disabled: true });
      const { release, done } = await holdLock(async (tx) => {
        await tx.user.update({ where: { id: a.userId }, data: { disabledAt: new Date() } });
      });
      const response = postJson(app, `/users/${target.userId}/enable`, {}, a.cookie);
      const statusOf = await waitsWhileHeld(response);
      release();
      await done;
      expect((await response).status).toBe(403);
      expect(statusOf()).toBe(403);
      const row = await prisma.user.findUniqueOrThrow({
        where: { id: target.userId },
        select: { disabledAt: true },
      });
      expect(row.disabledAt).not.toBeNull();
    });

    it("a role change waits for the lock, then succeeds when nothing changed", async () => {
      const [a, b] = await twoAdmins();
      const { release, done } = await holdLock();
      const response = demote(a, b);
      const statusOf = await waitsWhileHeld(response);
      release();
      await done;
      expect((await response).status).toBe(200);
      expect(statusOf()).toBe(200);
    });
  });
});
