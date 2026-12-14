import type { INestApplication } from "@nestjs/common";
import { randomUUID } from "node:crypto";
import type Redis from "ioredis";
import request from "supertest";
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

describe("POST /auth/logout (e2e)", () => {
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

  async function signIn() {
    const user = await userWithPassword(prisma);
    const res = await postJson(app, "/auth/login", {
      email: user.email,
      password: user.password,
    }).expect(200);
    const session = await prisma.session.findFirstOrThrow({ where: { userId: user.id } });
    const cookies = parseSetCookies(res);
    return {
      user,
      sessionId: session.id,
      cookie: sessionCookieHeader(res),
      refreshOnly: `__Host-ac_rt=${cookies.get("__Host-ac_rt")?.value ?? ""}`,
    };
  }

  const logout = (cookie?: string, ua = randomUUID()) =>
    postJson(app, "/auth/logout", {}, cookie).set("User-Agent", ua);

  async function expectLoggedOut(sessionId: string, userId: string, ua: string, cookie: string) {
    const session = await prisma.session.findUniqueOrThrow({ where: { id: sessionId } });
    expect(session.revokedAt).not.toBeNull();
    expect(session.revokedReason).toBe("logout");
    const rows = await prisma.auditLog.findMany({
      where: { action: "auth.logout", userAgent: ua },
    });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ actorType: "user", actorId: userId, targetId: sessionId });
    await request(app.getHttpServer()).get("/auth/me").set("Cookie", cookie).expect(401);
    await postJson(app, "/auth/refresh", {}, cookie).expect(401);
  }

  it("revokes the session, clears both cookies and writes auth.logout", async () => {
    const { user, sessionId, cookie } = await signIn();
    const ua = randomUUID();
    const res = await logout(cookie, ua).expect(204);
    const cookies = parseSetCookies(res);
    for (const name of ["__Host-ac_at", "__Host-ac_rt"]) {
      expect(cookies.get(name)).toMatchObject({
        value: "",
        attributes: { "max-age": "0", path: "/", secure: "", httponly: "", samesite: "Strict" },
      });
    }
    await expectLoggedOut(sessionId, user.id, ua, cookie);
  });

  it("works after the access token has expired", async () => {
    const { user, sessionId, cookie } = await signIn();
    await prisma.session.update({
      where: { id: sessionId },
      data: { accessExpiresAt: new Date(Date.now() - 1000) },
    });
    const ua = randomUUID();
    await logout(cookie, ua).expect(204);
    await expectLoggedOut(sessionId, user.id, ua, cookie);
  });

  it("works with only the refresh cookie", async () => {
    const { user, sessionId, cookie, refreshOnly } = await signIn();
    const ua = randomUUID();
    await logout(refreshOnly, ua).expect(204);
    await expectLoggedOut(sessionId, user.id, ua, cookie);
  });

  it("answers 204 without cookies and writes no audit row", async () => {
    const ua = randomUUID();
    await logout(undefined, ua).expect(204);
    await logout("__Host-ac_at=unknown; __Host-ac_rt=unknown", ua).expect(204);
    expect(await prisma.auditLog.count({ where: { userAgent: ua } })).toBe(0);
  });

  it("doesn't audit a second logout of the same session", async () => {
    const { cookie } = await signIn();
    const ua = randomUUID();
    await logout(cookie, ua).expect(204);
    await logout(cookie, ua).expect(204);
    expect(await prisma.auditLog.count({ where: { action: "auth.logout", userAgent: ua } })).toBe(
      1,
    );
  });

  it("requires the allowed Origin and an empty JSON body", async () => {
    const { cookie, sessionId } = await signIn();
    await request(app.getHttpServer())
      .post("/auth/logout")
      .set("Content-Type", "application/json")
      .set("Cookie", cookie)
      .send("{}")
      .expect(403);
    await postJson(app, "/auth/logout", { all: true }, cookie).expect(400);
    const session = await prisma.session.findUniqueOrThrow({ where: { id: sessionId } });
    expect(session.revokedAt).toBeNull();
  });
});
