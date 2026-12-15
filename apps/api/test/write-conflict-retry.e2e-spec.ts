import type { INestApplication } from "@nestjs/common";
import { randomBytes, randomUUID } from "node:crypto";
import type request from "supertest";
import { PrismaService } from "../src/prisma/prisma.service";
import { lockActiveAdmins } from "../src/users/admin-lock";
import {
  createTestApp,
  isolateActiveAdmins,
  postJson,
  sendJson,
  signedInUser,
  testConfig,
} from "./helpers";

/**
 * Recreates a real deadlock between two admin changes and checks the request is retried to a
 * normal answer instead of a 500.
 *
 * With the User(role, disabledAt) index, a transaction holding the admin lock that promotes a
 * user whose id sorts before the first active admin inserts an index entry into the gap that a
 * waiting admin change has queued a next-key lock on. InnoDB breaks the cycle by rolling back the
 * waiter (error 1213), which Prisma raises from the raw admin-lock query as P2010, not P2034.
 *
 * Needs --runInBand and a *_test database (isolateActiveAdmins).
 */
describe("deadlock retry for admin changes (e2e)", () => {
  let app: INestApplication;
  let prisma: PrismaService;
  /** Separate client for watching InnoDB, so the checks never queue behind the app's pool. */
  let observer: PrismaService;

  beforeAll(async () => {
    app = await createTestApp();
    prisma = app.get(PrismaService);
    observer = new PrismaService(testConfig().DATABASE_URL);
  });

  afterAll(async () => {
    await observer.$disconnect();
    await app.close();
  });

  /**
   * A uuid-shaped id smaller than any real uuid v7 (whose timestamp prefix is ~0x019...) and
   * smaller than every id this function returned before: the 48-bit prefix counts down with time.
   */
  let lastPrefix = Number.MAX_SAFE_INTEGER;
  function idSortingBeforeAllEarlierOnes(): string {
    const prefix = Math.min(lastPrefix - 1, 0x00ff_ffff_ffff - (Date.now() - 1_700_000_000_000));
    lastPrefix = prefix;
    const hex = prefix.toString(16).padStart(12, "0");
    return `${hex.slice(0, 8)}-${hex.slice(8)}-7000-8000-${randomBytes(6).toString("hex")}`;
  }

  async function deadlocks(): Promise<number> {
    const rows = await observer.$queryRaw<{ n: bigint | number }[]>`
      SELECT COUNT AS n FROM information_schema.INNODB_METRICS WHERE NAME = 'lock_deadlocks'`;
    return Number(rows[0]?.n ?? 0);
  }

  async function untilSomeTransactionWaits(): Promise<void> {
    for (let i = 0; i < 100; i++) {
      const rows = await observer.$queryRaw<{ n: bigint | number }[]>`
        SELECT COUNT(*) AS n FROM performance_schema.data_lock_waits`;
      if (Number(rows[0]?.n ?? 0) > 0) return;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    throw new Error("the request never waited for the admin lock");
  }

  type Scenario = {
    name: string;
    send: (actorCookie: string, targetId: string) => request.Test;
    targetDisabled: boolean;
    /** The audit row a successful request writes (exactly once, despite the retry). */
    action: "user.role_changed" | "user.disabled" | "user.enabled";
  };
  const scenarios: Scenario[] = [
    {
      name: "role change",
      send: (cookie, id) =>
        sendJson(app, "patch", `/users/${id}/role`, { role: "operator" }, cookie),
      targetDisabled: false,
      action: "user.role_changed",
    },
    {
      name: "disable",
      send: (cookie, id) => postJson(app, `/users/${id}/disable`, {}, cookie),
      targetDisabled: false,
      action: "user.disabled",
    },
    {
      name: "enable",
      send: (cookie, id) => postJson(app, `/users/${id}/enable`, {}, cookie),
      targetDisabled: true,
      action: "user.enabled",
    },
  ];

  it.each(scenarios)(
    "a $name that loses a deadlock is retried and ends 200 or 409, never 500",
    async ({ send, targetDisabled, action }) => {
      // An id that sorts before every active-admin index entry, including entries earlier tests
      // left delete-marked and not yet purged (a locking scan still locks those). Promoting an
      // older account does the same in production.
      const promoted = await prisma.user.create({
        data: {
          id: idSortingBeforeAllEarlierOnes(),
          email: `${randomUUID()}@example.test`,
          passwordHash: "x",
          role: "viewer",
        },
        select: { id: true },
      });
      const a = await signedInUser(prisma, "admin");
      const b = await signedInUser(prisma, "admin");
      const target = await signedInUser(prisma, "viewer", { disabled: targetDisabled });
      await isolateActiveAdmins(prisma, [a.userId, b.userId]);
      const before = await deadlocks();

      // Another admin change holds the lock and, after the request queues behind it, promotes
      // `promoted` (index entry inserted just before the first active admin).
      let locked!: () => void;
      const lockTaken = new Promise<void>((resolve) => (locked = resolve));
      let proceed!: () => void;
      const mayProceed = new Promise<void>((resolve) => (proceed = resolve));
      const holder = prisma.$transaction(
        async (tx) => {
          await lockActiveAdmins(tx);
          locked();
          await mayProceed;
          await tx.user.update({ where: { id: promoted.id }, data: { role: "admin" } });
        },
        { timeout: 20_000 },
      );
      await lockTaken;

      const response = send(b.cookie, target.userId);
      let status: number | undefined;
      const settled = response.then((res) => {
        status = res.status;
        return res;
      });
      try {
        await untilSomeTransactionWaits();
      } finally {
        proceed(); // always release the holder, so a failure can't leave a transaction open
        await holder;
      }
      const res = await settled;

      expect(await deadlocks()).toBeGreaterThan(before); // a deadlock really happened
      expect([200, 409]).toContain(status);
      expect(res.status).not.toBe(500);
      // The rolled-back try left nothing behind and the retry didn't write twice.
      const rows = await prisma.auditLog.count({
        where: { action, targetId: target.userId, actorId: b.userId },
      });
      expect(rows).toBe(res.status === 200 ? 1 : 0);
    },
  );
});
