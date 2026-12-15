import type { INestApplication } from "@nestjs/common";
import type Redis from "ioredis";
import type request from "supertest";
import { DATABASE_BUSY_BODY } from "../src/common/database-busy.filter";
import type { Prisma } from "../src/generated/prisma/client";
import { LOCK_WAIT_TIMEOUT_SECONDS, PrismaService } from "../src/prisma/prisma.service";
import { lockActiveAdmins } from "../src/users/admin-lock";
import {
  clearRedisPrefix,
  createTestApp,
  isolateActiveAdmins,
  postJson,
  rateLimitPrefixOf,
  sendJson,
  sessionCookieHeader,
  signedInUser,
  testConfig,
  testRedis,
  uniqueEmail,
  userWithPassword,
} from "./helpers";

/**
 * A request queued behind a row lock gives up after LOCK_WAIT_TIMEOUT_SECONDS (well before
 * Prisma's 5 s transaction timeout), answers 503 with Retry-After, and writes nothing.
 * The lock is held by a separate client, as another request or an admin's console would.
 *
 * Needs --runInBand and a *_test database (isolateActiveAdmins).
 */
describe("requests queued behind a held row lock (e2e)", () => {
  const LIMIT_MS = LOCK_WAIT_TIMEOUT_SECONDS * 1000;
  let app: INestApplication;
  let prisma: PrismaService;
  /** Holds the locks; separate from the app's pool so it never queues behind the request. */
  let holderClient: PrismaService;
  let redis: Redis;

  beforeAll(async () => {
    app = await createTestApp();
    prisma = app.get(PrismaService);
    holderClient = new PrismaService(testConfig().DATABASE_URL);
    redis = testRedis();
  });

  afterAll(async () => {
    await clearRedisPrefix(redis, rateLimitPrefixOf(app));
    await redis.quit();
    await holderClient.$disconnect();
    await app.close();
  });

  /** Takes a lock in a transaction of its own and keeps it until release() is called. */
  async function holdLock(take: (tx: Prisma.TransactionClient) => Promise<unknown>) {
    let locked!: () => void;
    const lockTaken = new Promise<void>((resolve) => (locked = resolve));
    let release!: () => void;
    const released = new Promise<void>((resolve) => (release = resolve));
    const holder = holderClient.$transaction(
      async (tx) => {
        await take(tx);
        locked();
        await released;
      },
      { timeout: 30_000 },
    );
    // If taking the lock fails, fail now instead of waiting for the jest timeout.
    await Promise.race([
      lockTaken,
      holder.then(() => {
        throw new Error("the holder ended without taking the lock");
      }),
    ]);
    return {
      /** Releases the lock and waits until the holder's transaction has ended. */
      async done(): Promise<void> {
        release();
        await holder;
      },
    };
  }

  const lockUserRow = (id: string) => (tx: Prisma.TransactionClient) =>
    tx.$queryRaw`SELECT id FROM \`User\` WHERE id = ${id} FOR UPDATE`;

  /** Sends the request while the lock is held; always releases the lock, even on failure. */
  async function whileLocked(
    take: (tx: Prisma.TransactionClient) => Promise<unknown>,
    send: () => request.Test,
  ): Promise<{ res: request.Response; elapsedMs: number }> {
    const lock = await holdLock(take);
    try {
      const started = Date.now();
      const res = await send();
      return { res, elapsedMs: Date.now() - started };
    } finally {
      await lock.done();
    }
  }

  function expectBusy({ res, elapsedMs }: { res: request.Response; elapsedMs: number }): void {
    // Waited for the lock the full limit, and gave up before Prisma's transaction timeout.
    expect(elapsedMs).toBeGreaterThanOrEqual(LIMIT_MS - 100);
    expect(elapsedMs).toBeLessThan(LIMIT_MS + 1_500);
    expect(res.status).toBe(503);
    expect(res.headers["retry-after"]).toBe("2");
    expect(res.headers["set-cookie"]).toBeUndefined();
    expect(res.body).toStrictEqual(DATABASE_BUSY_BODY);
  }

  const auditRowsFor = (...ids: string[]) =>
    prisma.auditLog.count({
      where: { OR: [{ actorId: { in: ids } }, { targetId: { in: ids } }] },
    });

  const sessionsOf = (userId: string) =>
    prisma.session.findMany({
      where: { userId },
      select: { id: true, revokedAt: true },
      orderBy: { id: "asc" },
    });

  const userRow = (id: string) =>
    prisma.user.findUniqueOrThrow({
      where: { id },
      select: { role: true, disabledAt: true, passwordHash: true, mustChangePassword: true },
    });

  it("sets the lock wait on the app's connections (the server default is left alone)", async () => {
    const rows = await prisma.$transaction(
      (tx) =>
        tx.$queryRaw<{ session: bigint | number; global: bigint | number }[]>`
        SELECT @@SESSION.innodb_lock_wait_timeout AS session,
               @@GLOBAL.innodb_lock_wait_timeout AS global`,
    );
    expect(Number(rows[0]?.session)).toBe(LOCK_WAIT_TIMEOUT_SECONDS);
    expect(Number(rows[0]?.global)).toBeGreaterThan(LOCK_WAIT_TIMEOUT_SECONDS);
  });

  describe("admin changes, with the admin lock held", () => {
    type Case = {
      name: string;
      targetDisabled: boolean;
      send: (cookie: string, targetId: string) => request.Test;
    };
    const cases: Case[] = [
      {
        name: "role change",
        targetDisabled: false,
        send: (cookie, id) =>
          sendJson(app, "patch", `/users/${id}/role`, { role: "operator" }, cookie),
      },
      {
        name: "disable",
        targetDisabled: false,
        send: (cookie, id) => postJson(app, `/users/${id}/disable`, {}, cookie),
      },
      {
        name: "enable",
        targetDisabled: true,
        send: (cookie, id) => postJson(app, `/users/${id}/enable`, {}, cookie),
      },
    ];

    it.each(cases)(
      "a $name gives up within the limit with 503 and changes nothing",
      async ({ targetDisabled, send }) => {
        const actor = await signedInUser(prisma, "admin");
        const target = await signedInUser(prisma, "viewer", { disabled: targetDisabled });
        await isolateActiveAdmins(prisma, [actor.userId]);
        const before = await userRow(target.userId);
        const sessionsBefore = await sessionsOf(target.userId);
        const auditBefore = await auditRowsFor(actor.userId, target.userId);

        expectBusy(await whileLocked(lockActiveAdmins, () => send(actor.cookie, target.userId)));

        expect(await userRow(target.userId)).toStrictEqual(before);
        expect(await sessionsOf(target.userId)).toStrictEqual(sessionsBefore);
        expect(await auditRowsFor(actor.userId, target.userId)).toBe(auditBefore);
      },
      15_000,
    );

    it("a create gives up within the limit with 503 and creates nothing (actor's row held)", async () => {
      const actor = await signedInUser(prisma, "admin");
      await isolateActiveAdmins(prisma, [actor.userId]);
      const email = uniqueEmail();
      const usersBefore = await prisma.user.count();
      const auditBefore = await auditRowsFor(actor.userId);

      expectBusy(
        await whileLocked(lockUserRow(actor.userId), () =>
          postJson(
            app,
            "/users",
            { email, role: "viewer", password: "a-long-enough-initial-password" },
            actor.cookie,
          ),
        ),
      );

      expect(await prisma.user.count({ where: { email } })).toBe(0);
      expect(await prisma.user.count()).toBe(usersBefore);
      expect(await auditRowsFor(actor.userId)).toBe(auditBefore);
    }, 15_000);
  });

  it("a login gives up within the limit with 503, sets no cookie and creates no session (user's row held)", async () => {
    const user = await userWithPassword(prisma);
    const before = await userRow(user.id);

    expectBusy(
      await whileLocked(lockUserRow(user.id), () =>
        postJson(app, "/auth/login", { email: user.email, password: user.password }),
      ),
    );

    expect(await sessionsOf(user.id)).toStrictEqual([]);
    expect(await prisma.refreshToken.count({ where: { session: { userId: user.id } } })).toBe(0);
    expect(await auditRowsFor(user.id)).toBe(0);
    expect(await userRow(user.id)).toStrictEqual(before);

    // Not a lasting failure: the same login works once the lock is gone.
    const retry = await postJson(app, "/auth/login", {
      email: user.email,
      password: user.password,
    });
    expect(retry.status).toBe(200);
  }, 15_000);

  it("a password change gives up within the limit with 503 and changes nothing (user's row held)", async () => {
    const user = await userWithPassword(prisma, { mustChangePassword: true });
    const login = await postJson(app, "/auth/login", {
      email: user.email,
      password: user.password,
    }).expect(200);
    const cookie = sessionCookieHeader(login);
    const before = await userRow(user.id);
    const sessionsBefore = await sessionsOf(user.id);
    const auditBefore = await auditRowsFor(user.id);

    expectBusy(
      await whileLocked(lockUserRow(user.id), () =>
        postJson(
          app,
          "/auth/password",
          { currentPassword: user.password, newPassword: "a-different-long-password" },
          cookie,
        ),
      ),
    );

    // Same hash, still flagged, the session neither revoked nor replaced, nothing audited.
    expect(await userRow(user.id)).toStrictEqual(before);
    expect(before.mustChangePassword).toBe(true);
    expect(await sessionsOf(user.id)).toStrictEqual(sessionsBefore);
    expect(sessionsBefore).toHaveLength(1);
    expect(sessionsBefore[0]?.revokedAt).toBeNull();
    expect(await auditRowsFor(user.id)).toBe(auditBefore);
  }, 15_000);
});
