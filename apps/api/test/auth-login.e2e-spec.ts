import type { INestApplication } from "@nestjs/common";
import { randomUUID } from "node:crypto";
import * as argon2 from "argon2";
import type Redis from "ioredis";
import request from "supertest";
import { MeResponseSchema } from "@agent-console/shared";
import { PasswordService } from "../src/auth/password.service";
import { PrismaService } from "../src/prisma/prisma.service";
import {
  clearRedisPrefix,
  createTestApp,
  parseSetCookies,
  postJson,
  rateLimitPrefixOf,
  sessionCookieHeader,
  TEST_ORIGIN,
  testRedis,
  uniqueEmail,
  userWithPassword,
} from "./helpers";

describe("POST /auth/login and GET /auth/me (e2e)", () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let redis: Redis;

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

  const login = (email: string, password: string, ua = randomUUID()) =>
    postJson(app, "/auth/login", { email, password }).set("User-Agent", ua);

  it("signs in, sets both __Host- cookies, and /auth/me returns the user", async () => {
    const user = await userWithPassword(prisma, { role: "operator" });
    const res = await login(user.email, user.password).expect(200);

    expect(MeResponseSchema.parse(res.body)).toEqual({
      id: user.id,
      email: user.email,
      role: "operator",
      mustChangePassword: false,
    });

    const cookies = parseSetCookies(res);
    for (const [name, maxAge] of [
      ["__Host-ac_at", "900"],
      ["__Host-ac_rt", "604800"],
    ] as const) {
      const cookie = cookies.get(name);
      expect(cookie?.value).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(cookie?.attributes).toMatchObject({
        httponly: "",
        secure: "",
        samesite: "Strict",
        path: "/",
        "max-age": maxAge,
      });
      expect(cookie?.attributes).not.toHaveProperty("domain");
    }

    const me = await request(app.getHttpServer())
      .get("/auth/me")
      .set("Cookie", sessionCookieHeader(res))
      .expect(200);
    expect(me.body).toEqual(res.body);
  });

  it("returns mustChangePassword: true from login and /auth/me for a flagged user", async () => {
    const user = await userWithPassword(prisma, { mustChangePassword: true });
    const res = await login(user.email, user.password).expect(200);
    expect(MeResponseSchema.parse(res.body).mustChangePassword).toBe(true);
    expect(parseSetCookies(res).get("__Host-ac_at")?.value).toBeDefined();

    const me = await request(app.getHttpServer())
      .get("/auth/me")
      .set("Cookie", sessionCookieHeader(res))
      .expect(200);
    expect(MeResponseSchema.parse(me.body)).toEqual({
      id: user.id,
      email: user.email,
      role: "viewer",
      mustChangePassword: true,
    });
  });

  it("stores only token hashes and writes an auth.login audit row with the session", async () => {
    const user = await userWithPassword(prisma);
    const ua = randomUUID();
    const res = await login(user.email, user.password, ua).expect(200);
    const accessToken = parseSetCookies(res).get("__Host-ac_at")?.value ?? "";

    const session = await prisma.session.findFirstOrThrow({
      where: { userId: user.id },
      include: { refreshTokens: true },
    });
    expect(session.accessTokenHash).toMatch(/^[0-9a-f]{64}$/);
    expect(session.accessTokenHash).not.toBe(accessToken);
    expect(session.userAgent).toBe(ua);
    expect(session.refreshTokens).toHaveLength(1);
    expect(session.refreshTokens[0]?.expiresAt.getTime()).toBeLessThanOrEqual(
      session.expiresAt.getTime(),
    );

    const rows = await prisma.auditLog.findMany({ where: { action: "auth.login", userAgent: ua } });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      actorType: "user",
      actorId: user.id,
      targetType: "session",
      targetId: session.id,
    });
  });

  it("signs in with the fullwidth spelling of the email", async () => {
    const user = await userWithPassword(prisma, {
      email: `fw-${randomUUID().slice(0, 8)}@example.com`,
    });
    const fullwidth = user.email.replace(/[!-~]/g, (c) =>
      String.fromCharCode(c.charCodeAt(0) + 0xfee0),
    );
    await login(fullwidth, user.password).expect(200);
  });

  it("gives unknown email, wrong password and disabled account the same 401", async () => {
    const active = await userWithPassword(prisma);
    const disabled = await userWithPassword(prisma, { disabled: true });
    const unknownEmail = uniqueEmail();

    const responses = [
      await login(unknownEmail, "whatever-password").expect(401),
      await login(active.email, "wrong-password").expect(401),
      await login(disabled.email, disabled.password).expect(401),
    ];
    for (const res of responses) {
      expect(res.body).toEqual(responses[0]?.body);
      expect(res.headers["set-cookie"]).toBeUndefined();
    }
    expect(responses[0]?.body.message).toBe("Invalid email or password");
  });

  it("audits failed logins, storing nothing about an unknown email", async () => {
    const active = await userWithPassword(prisma);
    const uaKnown = randomUUID();
    const uaUnknown = randomUUID();
    const unknownEmail = uniqueEmail();
    await login(active.email, "wrong-password", uaKnown).expect(401);
    await login(unknownEmail, "whatever-password", uaUnknown).expect(401);

    const known = await prisma.auditLog.findFirstOrThrow({ where: { userAgent: uaKnown } });
    expect(known).toMatchObject({
      action: "auth.login_failed",
      actorType: "anonymous",
      actorId: null,
      targetType: "user",
      targetId: active.id,
      metadata: { reason: "bad_password" },
    });

    const unknown = await prisma.auditLog.findFirstOrThrow({ where: { userAgent: uaUnknown } });
    expect(unknown).toMatchObject({
      action: "auth.login_failed",
      targetType: null,
      targetId: null,
      metadata: { reason: "unknown_account" },
    });
    const localPart = unknownEmail.split("@")[0] ?? "";
    expect(JSON.stringify({ ...unknown, id: String(unknown.id) })).not.toContain(localPart);
  });

  it("upgrades a hash made with weaker argon2 parameters on login", async () => {
    const email = uniqueEmail();
    const password = "an old but valid password";
    const weak = await argon2.hash(password, {
      type: argon2.argon2id,
      timeCost: 1,
      memoryCost: 8192,
    });
    const created = await prisma.user.create({
      data: { email, passwordHash: weak },
      select: { id: true },
    });

    await login(email, password).expect(200);

    const user = await prisma.user.findUniqueOrThrow({ where: { id: created.id } });
    expect(user.passwordHash.startsWith("$argon2id$v=19$m=19456,t=2,p=1$")).toBe(true);
    await expect(argon2.verify(user.passwordHash, password)).resolves.toBe(true);
    const row = await prisma.auditLog.findFirstOrThrow({
      where: { action: "auth.login", actorId: created.id },
    });
    expect(row.metadata).toEqual({ argon2ParamsUpgraded: true });
  });

  it("refuses a missing Origin (403), a form body (415), extra fields and oversized passwords (400)", async () => {
    const user = await userWithPassword(prisma);
    await request(app.getHttpServer())
      .post("/auth/login")
      .set("Content-Type", "application/json")
      .send(JSON.stringify({ email: user.email, password: user.password }))
      .expect(403);
    await request(app.getHttpServer())
      .post("/auth/login")
      .set("Origin", TEST_ORIGIN)
      .type("form")
      .send({ email: user.email, password: user.password })
      .expect(415);
    await postJson(app, "/auth/login", {
      email: user.email,
      password: user.password,
      role: "admin",
    }).expect(400);
    await postJson(app, "/auth/login", { email: user.email, password: "x".repeat(129) }).expect(
      400,
    );
  });

  it("refuses an accented spelling at validation, before any lookup or rate-limit bucket", async () => {
    await postJson(app, "/auth/login", { email: "admín@example.com", password: "x" }).expect(400);
  });

  it("returns 401 from /auth/me without a session", async () => {
    await request(app.getHttpServer()).get("/auth/me").expect(401);
  });
});

describe("login rate limits (e2e)", () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let redis: Redis;

  beforeAll(async () => {
    app = await createTestApp([], { rateLimit: { ipLimit: 8, emailLimit: 5 } });
    prisma = app.get(PrismaService);
    redis = testRedis();
  });

  afterEach(async () => {
    await clearRedisPrefix(redis, rateLimitPrefixOf(app));
  });

  afterAll(async () => {
    await redis.quit();
    await app.close();
  });

  it("returns 429 with Retry-After on the 6th attempt for one account, even with the right password", async () => {
    const user = await userWithPassword(prisma);
    for (let i = 0; i < 5; i++) {
      await postJson(app, "/auth/login", { email: user.email, password: "wrong" }).expect(401);
    }
    const res = await postJson(app, "/auth/login", {
      email: user.email,
      password: user.password,
    }).expect(429);
    expect(Number(res.headers["retry-after"])).toBeGreaterThan(0);
    expect(Number(res.headers["retry-after"])).toBeLessThanOrEqual(900);
    expect(res.headers["set-cookie"]).toBeUndefined();

    const limited = await prisma.auditLog.findMany({
      where: { action: "auth.login_rate_limited", targetId: user.id },
    });
    expect(limited).toHaveLength(1);
    expect(limited[0]?.metadata).toEqual({ scope: "email" });
  });

  it("counts the fullwidth spelling of an email against the same bucket", async () => {
    const user = await userWithPassword(prisma, {
      email: `bucket-${randomUUID().slice(0, 8)}@example.com`,
    });
    const fullwidth = user.email.replace(/[!-~]/g, (c) =>
      String.fromCharCode(c.charCodeAt(0) + 0xfee0),
    );
    for (let i = 0; i < 3; i++) {
      await postJson(app, "/auth/login", { email: user.email, password: "wrong" }).expect(401);
    }
    for (let i = 0; i < 2; i++) {
      await postJson(app, "/auth/login", { email: fullwidth, password: "wrong" }).expect(401);
    }
    await postJson(app, "/auth/login", { email: fullwidth, password: user.password }).expect(429);
    await postJson(app, "/auth/login", { email: user.email, password: user.password }).expect(429);
  });

  it("resets the account's counter after a successful login", async () => {
    const user = await userWithPassword(prisma);
    for (let i = 0; i < 4; i++) {
      await postJson(app, "/auth/login", { email: user.email, password: "wrong" }).expect(401);
    }
    await postJson(app, "/auth/login", { email: user.email, password: user.password }).expect(200);
    for (let i = 0; i < 2; i++) {
      await postJson(app, "/auth/login", { email: user.email, password: "wrong" }).expect(401);
    }
  });

  it("limits attempts per IP across different emails", async () => {
    for (let i = 0; i < 8; i++) {
      await postJson(app, "/auth/login", { email: uniqueEmail(), password: "wrong" }).expect(401);
    }
    await postJson(app, "/auth/login", { email: uniqueEmail(), password: "wrong" }).expect(429);
  });

  describe("racing an admin disable or a password change", () => {
    /** Runs `during` once, right after the first password check (before login's transaction). */
    async function loginWhile(
      user: { email: string; password: string },
      during: () => Promise<unknown>,
    ) {
      const realVerify = PasswordService.prototype.verify;
      let ran = false;
      const spy = jest
        .spyOn(PasswordService.prototype, "verify")
        .mockImplementation(async function (this: PasswordService, hash: string, password: string) {
          const ok = await realVerify.call(this, hash, password);
          if (!ran) {
            ran = true;
            await during();
          }
          return ok;
        });
      try {
        return await postJson(app, "/auth/login", { email: user.email, password: user.password });
      } finally {
        spy.mockRestore();
      }
    }

    const disableNow = (userId: string) =>
      prisma.$transaction([
        prisma.user.update({ where: { id: userId }, data: { disabledAt: new Date() } }),
        prisma.session.updateMany({
          where: { userId, revokedAt: null },
          data: { revokedAt: new Date(), revokedReason: "user_disabled" },
        }),
      ]);

    it("returns 401 and creates no session if the account is disabled after the password check", async () => {
      const user = await userWithPassword(prisma, { role: "operator" });
      const res = await loginWhile(user, () => disableNow(user.id));
      expect(res.status).toBe(401);
      expect(res.headers["set-cookie"] ?? []).toEqual(
        expect.not.arrayContaining([expect.stringMatching(/=[^;]+;/)]),
      );
      // No session exists that re-enabling the account would bring back.
      expect(await prisma.session.count({ where: { userId: user.id } })).toBe(0);
      expect(
        await prisma.auditLog.findMany({
          where: { targetId: user.id, action: { in: ["auth.login", "auth.login_failed"] } },
          select: { action: true, metadata: true },
        }),
      ).toEqual([{ action: "auth.login_failed", metadata: { reason: "disabled" } }]);

      // Re-enabling doesn't revive anything: the user has to log in again.
      await prisma.user.update({ where: { id: user.id }, data: { disabledAt: null } });
      expect(await prisma.session.count({ where: { userId: user.id, revokedAt: null } })).toBe(0);
    });

    it("returns 401 and creates no session if the password is changed after the password check", async () => {
      // An attacker who knows the old password logs in while the owner changes it: the change
      // revokes every session, so login must not add one from the old password afterwards.
      const user = await userWithPassword(prisma, { role: "operator" });
      const newHash = await new PasswordService().hash(`new-${randomUUID()}`);
      const res = await loginWhile(user, () =>
        prisma.$transaction([
          prisma.user.update({ where: { id: user.id }, data: { passwordHash: newHash } }),
          prisma.session.updateMany({
            where: { userId: user.id, revokedAt: null },
            data: { revokedAt: new Date(), revokedReason: "password_change" },
          }),
        ]),
      );
      expect(res.status).toBe(401);
      expect(await prisma.session.count({ where: { userId: user.id, revokedAt: null } })).toBe(0);
      const stored = await prisma.user.findUniqueOrThrow({
        where: { id: user.id },
        select: { passwordHash: true },
      });
      expect(stored.passwordHash).toBe(newHash); // login didn't rehash over the new password
      expect(
        await prisma.auditLog.findMany({
          where: { targetId: user.id, action: { in: ["auth.login", "auth.login_failed"] } },
          select: { action: true, metadata: true },
        }),
      ).toEqual([{ action: "auth.login_failed", metadata: { reason: "bad_password" } }]);
    });

    it("still logs in if another login re-hashed the same password meanwhile", async () => {
      const user = await userWithPassword(prisma, { role: "operator" });
      const sameHash = await new PasswordService().hash(user.password); // new salt, same password
      const res = await loginWhile(user, () =>
        prisma.user.update({ where: { id: user.id }, data: { passwordHash: sameHash } }),
      );
      expect(res.status).toBe(200);
      const stored = await prisma.user.findUniqueOrThrow({
        where: { id: user.id },
        select: { passwordHash: true },
      });
      expect(stored.passwordHash).toBe(sameHash);
      expect(await prisma.session.count({ where: { userId: user.id, revokedAt: null } })).toBe(1);
    });

    it("still logs in when nothing changes during the password check", async () => {
      const user = await userWithPassword(prisma, { role: "operator" });
      const res = await loginWhile(user, async () => undefined);
      expect(res.status).toBe(200);
      expect(await prisma.session.count({ where: { userId: user.id, revokedAt: null } })).toBe(1);
    });
  });
});
