import type { INestApplication } from "@nestjs/common";
import { randomUUID } from "node:crypto";
import type Redis from "ioredis";
import request from "supertest";
import { AuthService } from "../src/auth/auth.service";
import { PasswordService } from "../src/auth/password.service";
import { PrismaService } from "../src/prisma/prisma.service";
import {
  clearRedisPrefix,
  createTestApp,
  parseSetCookies,
  postJson,
  rateLimitPrefixOf,
  sessionCookieHeader,
  testRedis,
  userWithPassword,
} from "./helpers";

describe("POST /auth/password (e2e)", () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let redis: Redis;
  const http = () => request(app.getHttpServer());
  const newPassword = () => `new-${randomUUID()}`;

  beforeAll(async () => {
    app = await createTestApp();
    prisma = app.get(PrismaService);
    redis = testRedis();
  });

  afterAll(async () => {
    await clearRedisPrefix(redis, rateLimitPrefixOf(app));
    await redis.quit();
    await app.close();
  });

  async function signedIn() {
    const user = await userWithPassword(prisma, { role: "operator" });
    const login = await postJson(app, "/auth/login", {
      email: user.email,
      password: user.password,
    }).expect(200);
    return { ...user, cookie: sessionCookieHeader(login) };
  }

  const change = (cookie: string | undefined, body: object) =>
    postJson(app, "/auth/password", body, cookie);
  const auditRows = (userId: string, action: string) =>
    prisma.auditLog.findMany({
      where: { targetId: userId, action },
      select: { actorType: true, actorId: true, metadata: true },
    });

  it("returns 401 without a session", async () => {
    await change(undefined, { currentPassword: "x", newPassword: newPassword() }).expect(401);
  });

  it("returns 403 for a wrong current password, audits it and changes nothing", async () => {
    const user = await signedIn();
    const before = await prisma.user.findUnique({
      where: { id: user.id },
      select: { passwordHash: true },
    });
    const res = await change(user.cookie, {
      currentPassword: "not-the-password",
      newPassword: newPassword(),
    }).expect(403);
    expect(JSON.stringify(res.body)).not.toContain("not-the-password");
    expect(await auditRows(user.id, "user.password_change_failed")).toEqual([
      { actorType: "user", actorId: user.id, metadata: { reason: "bad_password" } },
    ]);
    expect(
      await prisma.user.findUnique({ where: { id: user.id }, select: { passwordHash: true } }),
    ).toEqual(before);
    await http().get("/auth/me").set("Cookie", user.cookie).expect(200);
  });

  it("rejects a short new password, the same password and unknown fields with 400", async () => {
    const user = await signedIn();
    for (const body of [
      { currentPassword: user.password, newPassword: "short" },
      { currentPassword: user.password, newPassword: user.password },
      { currentPassword: user.password, newPassword: newPassword(), extra: 1 },
      { currentPassword: user.password },
      { newPassword: newPassword() },
      {},
    ]) {
      await change(user.cookie, body).expect(400);
    }
    // Validation failures don't count against the limit or write audit rows.
    expect(await auditRows(user.id, "user.password_change_failed")).toEqual([]);
    expect(await auditRows(user.id, "user.password_changed")).toEqual([]);
  });

  it("revokes every session, rotates the cookies and audits the change", async () => {
    const user = await signedIn();
    const otherLogin = await postJson(app, "/auth/login", {
      email: user.email,
      password: user.password,
    }).expect(200);
    const otherCookie = sessionCookieHeader(otherLogin);
    const fresh = newPassword();

    const res = await change(user.cookie, {
      currentPassword: user.password,
      newPassword: fresh,
    }).expect(204);
    const cookies = parseSetCookies(res);
    expect(cookies.get("__Host-ac_at")?.value).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(cookies.get("__Host-ac_rt")?.value).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(cookies.get("__Host-ac_at")?.attributes).toMatchObject({
      httponly: "",
      secure: "",
      samesite: "Strict",
    });
    const newCookie = sessionCookieHeader(res);

    // Old cookies, including the one that made the request, are dead.
    for (const old of [user.cookie, otherCookie]) {
      await http().get("/auth/me").set("Cookie", old).expect(401);
      await postJson(app, "/auth/refresh", {}, old).expect(401);
    }
    expect((await http().get("/auth/me").set("Cookie", newCookie).expect(200)).body.id).toBe(
      user.id,
    );
    expect(
      await prisma.session.findMany({
        where: { userId: user.id, revokedAt: null },
        select: { id: true },
      }),
    ).toHaveLength(1);
    expect(
      await prisma.session.count({ where: { userId: user.id, revokedReason: "password_change" } }),
    ).toBe(2);

    expect(await auditRows(user.id, "user.password_changed")).toEqual([
      {
        actorType: "user",
        actorId: user.id,
        metadata: { sessionsRevoked: 2, changeRequired: false },
      },
    ]);
    await postJson(app, "/auth/login", { email: user.email, password: user.password }).expect(401);
    await postJson(app, "/auth/login", { email: user.email, password: fresh }).expect(200);
  });

  it("answers 429 with Retry-After on the 6th attempt, audits it once and does no password work", async () => {
    const user = await signedIn();
    for (let i = 0; i < 5; i++) {
      await change(user.cookie, {
        currentPassword: `wrong-${i}`,
        newPassword: newPassword(),
      }).expect(403);
    }
    const sixth = await change(user.cookie, {
      currentPassword: user.password,
      newPassword: newPassword(),
    }).expect(429);
    expect(Number(sixth.headers["retry-after"])).toBeGreaterThan(0);
    await change(user.cookie, {
      currentPassword: user.password,
      newPassword: newPassword(),
    }).expect(429);

    expect(await auditRows(user.id, "user.password_change_failed")).toHaveLength(6);
    expect(
      (await auditRows(user.id, "user.password_change_failed")).filter(
        (r) => (r.metadata as { reason?: string }).reason === "rate_limited",
      ),
    ).toHaveLength(1);
    // The right password was refused too, so nothing changed.
    await postJson(app, "/auth/login", { email: user.email, password: user.password }).expect(200);
  });

  it("starts the counter again after a successful change", async () => {
    const user = await signedIn();
    for (let i = 0; i < 4; i++) {
      await change(user.cookie, {
        currentPassword: `wrong-${i}`,
        newPassword: newPassword(),
      }).expect(403);
    }
    const fresh = newPassword();
    const res = await change(user.cookie, {
      currentPassword: user.password,
      newPassword: fresh,
    }).expect(204);
    const cookie = sessionCookieHeader(res);
    for (let i = 0; i < 5; i++) {
      await change(cookie, { currentPassword: `wrong-${i}`, newPassword: newPassword() }).expect(
        403,
      );
    }
    await change(cookie, { currentPassword: fresh, newPassword: newPassword() }).expect(429);
  });

  it("answers 409 for the request that loses a concurrent change of the same password", async () => {
    const user = await signedIn();
    const service = app.get(AuthService);
    // Hold a row lock so both requests verify the current password against the same hash and
    // then queue on the update; the one that goes second finds the hash already replaced.
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    let locked!: () => void;
    const lockTaken = new Promise<void>((resolve) => (locked = resolve));
    const holder = prisma.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT id FROM \`User\` WHERE id = ${user.id} FOR UPDATE`;
        locked();
        await held;
      },
      { timeout: 20_000 },
    );
    await lockTaken;
    const attempts = [newPassword(), newPassword()].map((fresh) =>
      service.changePassword(user.id, { currentPassword: user.password, newPassword: fresh }, {}),
    );
    await new Promise((resolve) => setTimeout(resolve, 1000));
    release();
    await holder;
    const outcomes = (await Promise.all(attempts)).map((o) => o.kind).sort();
    expect(outcomes).toEqual(["conflict", "ok"]);
    expect(await auditRows(user.id, "user.password_changed")).toHaveLength(1);
  });

  it("returns 401 and creates no session if the account is disabled while the new password is hashed", async () => {
    const user = await signedIn();
    const before = await prisma.user.findUniqueOrThrow({
      where: { id: user.id },
      select: { passwordHash: true },
    });
    const sessionsBefore = await prisma.session.count({ where: { userId: user.id } });
    const realHash = PasswordService.prototype.hash;
    const spy = jest.spyOn(PasswordService.prototype, "hash").mockImplementation(async function (
      this: PasswordService,
      password: string,
    ) {
      // An admin disables the account (revoking its sessions) between verify and the update.
      await prisma.$transaction([
        prisma.user.update({ where: { id: user.id }, data: { disabledAt: new Date() } }),
        prisma.session.updateMany({
          where: { userId: user.id, revokedAt: null },
          data: { revokedAt: new Date(), revokedReason: "user_disabled" },
        }),
      ]);
      return realHash.call(this, password);
    });
    let outcome;
    try {
      outcome = await app
        .get(AuthService)
        .changePassword(
          user.id,
          { currentPassword: user.password, newPassword: newPassword() },
          {},
        );
    } finally {
      spy.mockRestore();
    }
    expect(outcome).toEqual({ kind: "invalid" });
    const after = await prisma.user.findUniqueOrThrow({
      where: { id: user.id },
      select: { passwordHash: true },
    });
    expect(after.passwordHash).toBe(before.passwordHash);
    // No new session that re-enabling the account would bring back.
    expect(await prisma.session.count({ where: { userId: user.id } })).toBe(sessionsBefore);
    expect(await prisma.session.count({ where: { userId: user.id, revokedAt: null } })).toBe(0);
    expect(await auditRows(user.id, "user.password_changed")).toEqual([]);
  });

  describe("with a pending password change", () => {
    async function flaggedSignedIn(role: "viewer" | "admin" = "viewer") {
      const user = await userWithPassword(prisma, { role, mustChangePassword: true });
      const login = await postJson(app, "/auth/login", {
        email: user.email,
        password: user.password,
      }).expect(200);
      return { ...user, cookie: sessionCookieHeader(login) };
    }
    const flagOf = async (id: string) =>
      (await prisma.user.findUniqueOrThrow({ where: { id }, select: { mustChangePassword: true } }))
        .mustChangePassword;

    it("clears the flag, rotates sessions and audits changeRequired: true", async () => {
      const user = await flaggedSignedIn("admin");
      const fresh = newPassword();
      const res = await change(user.cookie, {
        currentPassword: user.password,
        newPassword: fresh,
      }).expect(204);
      expect(await flagOf(user.id)).toBe(false);
      expect(await auditRows(user.id, "user.password_changed")).toEqual([
        {
          actorType: "user",
          actorId: user.id,
          metadata: { sessionsRevoked: 1, changeRequired: true },
        },
      ]);
      await http().get("/auth/me").set("Cookie", user.cookie).expect(401);
      const me = await http().get("/auth/me").set("Cookie", sessionCookieHeader(res)).expect(200);
      expect(me.body.mustChangePassword).toBe(false);
      const relogin = await postJson(app, "/auth/login", {
        email: user.email,
        password: fresh,
      }).expect(200);
      expect(relogin.body.mustChangePassword).toBe(false);
    });

    it("keeps the flag after a wrong current password and after a 400", async () => {
      const user = await flaggedSignedIn();
      await change(user.cookie, {
        currentPassword: "not-the-password",
        newPassword: newPassword(),
      }).expect(403);
      await change(user.cookie, {
        currentPassword: user.password,
        newPassword: user.password,
      }).expect(400);
      await change(user.cookie, { currentPassword: user.password, newPassword: "short" }).expect(
        400,
      );
      expect(await flagOf(user.id)).toBe(true);
      expect(await auditRows(user.id, "user.password_changed")).toEqual([]);
      const me = await http().get("/auth/me").set("Cookie", user.cookie).expect(200);
      expect(me.body.mustChangePassword).toBe(true);
    });

    it("keeps the flag when rate limited", async () => {
      const user = await flaggedSignedIn();
      for (let i = 0; i < 5; i++) {
        await change(user.cookie, {
          currentPassword: `wrong-${i}`,
          newPassword: newPassword(),
        }).expect(403);
      }
      await change(user.cookie, {
        currentPassword: user.password,
        newPassword: newPassword(),
      }).expect(429);
      expect(await flagOf(user.id)).toBe(true);
    });

    it("keeps the flag for the request that loses a concurrent change, and clears it for the winner", async () => {
      const user = await flaggedSignedIn();
      const service = app.get(AuthService);
      let release!: () => void;
      const held = new Promise<void>((resolve) => (release = resolve));
      let locked!: () => void;
      const lockTaken = new Promise<void>((resolve) => (locked = resolve));
      const holder = prisma.$transaction(
        async (tx) => {
          await tx.$queryRaw`SELECT id FROM \`User\` WHERE id = ${user.id} FOR UPDATE`;
          locked();
          await held;
        },
        { timeout: 20_000 },
      );
      await lockTaken;
      const attempts = [newPassword(), newPassword()].map((fresh) =>
        service.changePassword(user.id, { currentPassword: user.password, newPassword: fresh }, {}),
      );
      await new Promise((resolve) => setTimeout(resolve, 1000));
      release();
      await holder;
      const outcomes = (await Promise.all(attempts)).map((o) => o.kind).sort();
      expect(outcomes).toEqual(["conflict", "ok"]);
      // Exactly one change committed, and it is the one that cleared the flag.
      expect(await flagOf(user.id)).toBe(false);
      expect(await auditRows(user.id, "user.password_changed")).toEqual([
        expect.objectContaining({ metadata: { sessionsRevoked: 1, changeRequired: true } }),
      ]);
    });

    it("keeps the flag when the account is disabled while the new password is hashed", async () => {
      const user = await flaggedSignedIn();
      const realHash = PasswordService.prototype.hash;
      const spy = jest.spyOn(PasswordService.prototype, "hash").mockImplementation(async function (
        this: PasswordService,
        password: string,
      ) {
        await prisma.user.update({ where: { id: user.id }, data: { disabledAt: new Date() } });
        return realHash.call(this, password);
      });
      let outcome;
      try {
        outcome = await app
          .get(AuthService)
          .changePassword(
            user.id,
            { currentPassword: user.password, newPassword: newPassword() },
            {},
          );
      } finally {
        spy.mockRestore();
      }
      expect(outcome).toEqual({ kind: "invalid" });
      expect(await flagOf(user.id)).toBe(true);
    });
  });
});
