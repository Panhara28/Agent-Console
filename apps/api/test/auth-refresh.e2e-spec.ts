import type { INestApplication } from "@nestjs/common";
import { randomUUID } from "node:crypto";
import type Redis from "ioredis";
import request from "supertest";
import { hashToken } from "../src/common/tokens";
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

describe("POST /auth/refresh (e2e)", () => {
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

  /** Signs a fresh user in and returns the cookie header and ids. */
  async function signIn() {
    const user = await userWithPassword(prisma);
    const res = await postJson(app, "/auth/login", {
      email: user.email,
      password: user.password,
    }).expect(200);
    const session = await prisma.session.findFirstOrThrow({ where: { userId: user.id } });
    return { user, cookie: sessionCookieHeader(res), sessionId: session.id };
  }

  const refresh = (cookie?: string, ua = randomUUID()) =>
    postJson(app, "/auth/refresh", {}, cookie).set("User-Agent", ua);
  const me = (cookie: string) => request(app.getHttpServer()).get("/auth/me").set("Cookie", cookie);

  function expectCleared(res: { headers: Record<string, unknown> }) {
    const cookies = parseSetCookies(res);
    for (const name of ["__Host-ac_at", "__Host-ac_rt"]) {
      expect(cookies.get(name)).toMatchObject({ value: "", attributes: { "max-age": "0" } });
    }
  }

  it("rotates both tokens; the old access token stops working and the new one works", async () => {
    const { cookie, sessionId, user } = await signIn();
    const ua = randomUUID();
    const res = await refresh(cookie, ua).expect(204);
    const next = sessionCookieHeader(res);
    expect(next).not.toBe(cookie);

    const cookies = parseSetCookies(res);
    expect(cookies.get("__Host-ac_at")?.attributes).toMatchObject({
      httponly: "",
      secure: "",
      samesite: "Strict",
      path: "/",
      "max-age": "900",
    });
    expect(Number(cookies.get("__Host-ac_rt")?.attributes["max-age"])).toBeGreaterThan(604_700);

    await me(cookie).expect(401);
    await me(next).expect(200);

    const tokens = await prisma.refreshToken.findMany({
      where: { sessionId },
      orderBy: { createdAt: "asc" },
    });
    expect(tokens).toHaveLength(2);
    expect(tokens[0]?.rotatedAt).not.toBeNull();
    expect(tokens[1]?.rotatedAt).toBeNull();

    const audit = await prisma.auditLog.findMany({
      where: { action: "auth.refresh", userAgent: ua },
    });
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({
      actorId: user.id,
      targetType: "session",
      targetId: sessionId,
    });
  });

  it("replaying a used refresh token revokes the whole session and is audited", async () => {
    const { cookie: stolen, sessionId } = await signIn();
    // The legitimate client rotates first...
    const legit = sessionCookieHeader(await refresh(stolen).expect(204));
    await me(legit).expect(200);

    // ...then the old refresh token is replayed.
    const ua = randomUUID();
    const replay = await refresh(stolen, ua).expect(401);
    expectCleared(replay);

    const session = await prisma.session.findUniqueOrThrow({ where: { id: sessionId } });
    expect(session.revokedAt).not.toBeNull();
    expect(session.revokedReason).toBe("refresh_reuse");

    // Everything issued in this session is dead: the rotated access and refresh tokens too.
    await me(legit).expect(401);
    await refresh(legit).expect(401);

    const rows = await prisma.auditLog.findMany({
      where: { action: "auth.refresh_reuse_detected", userAgent: ua },
    });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      actorType: "anonymous",
      targetType: "session",
      targetId: sessionId,
    });
  });

  it("two parallel refreshes with one token: exactly one succeeds, and the session ends up revoked", async () => {
    const { cookie, sessionId } = await signIn();
    const results = await Promise.all([refresh(cookie), refresh(cookie)]);
    expect(results.map((r) => r.status).sort()).toEqual([204, 401]);

    const session = await prisma.session.findUniqueOrThrow({ where: { id: sessionId } });
    expect(session.revokedReason).toBe("refresh_reuse");
    const winner = results.find((r) => r.status === 204);
    if (!winner) throw new Error("no successful refresh");
    await me(sessionCookieHeader(winner)).expect(401);
  });

  it("returns 401 and clears cookies without a refresh cookie or with an unknown one", async () => {
    expectCleared(await refresh().expect(401));
    expectCleared(await refresh("__Host-ac_rt=not-a-real-token").expect(401));
  });

  it.each([
    ["an expired refresh token", "token"],
    ["a session past its absolute limit", "sessionExpired"],
    ["a revoked session", "revoked"],
    ["a disabled user", "disabled"],
  ] as const)("refuses %s", async (_label, what) => {
    const { cookie, sessionId, user } = await signIn();
    const past = new Date(Date.now() - 1000);
    if (what === "token") {
      await prisma.refreshToken.updateMany({ where: { sessionId }, data: { expiresAt: past } });
    } else if (what === "sessionExpired") {
      await prisma.session.update({ where: { id: sessionId }, data: { expiresAt: past } });
    } else if (what === "revoked") {
      await prisma.session.update({
        where: { id: sessionId },
        data: { revokedAt: past, revokedReason: "logout" },
      });
    } else {
      await prisma.user.update({ where: { id: user.id }, data: { disabledAt: past } });
    }
    expectCleared(await refresh(cookie).expect(401));
    // A refused token isn't reuse: no rotation happened.
    const rotated = await prisma.refreshToken.count({
      where: { sessionId, rotatedAt: { not: null } },
    });
    expect(rotated).toBe(0);
  });

  it("never issues tokens that outlive the session", async () => {
    const { cookie, sessionId } = await signIn();
    const sessionEnd = new Date(Date.now() + 60_000);
    await prisma.session.update({ where: { id: sessionId }, data: { expiresAt: sessionEnd } });

    const res = await refresh(cookie).expect(204);
    const cookies = parseSetCookies(res);
    expect(Number(cookies.get("__Host-ac_at")?.attributes["max-age"])).toBeLessThanOrEqual(60);
    expect(Number(cookies.get("__Host-ac_rt")?.attributes["max-age"])).toBeLessThanOrEqual(60);

    const refreshValue = cookies.get("__Host-ac_rt")?.value ?? "";
    const token = await prisma.refreshToken.findUniqueOrThrow({
      where: { tokenHash: hashToken(refreshValue) },
    });
    expect(token.expiresAt.getTime()).toBeLessThanOrEqual(sessionEnd.getTime());
    const session = await prisma.session.findUniqueOrThrow({ where: { id: sessionId } });
    expect(session.accessExpiresAt.getTime()).toBeLessThanOrEqual(sessionEnd.getTime());
  });

  it("requires an empty JSON body and the allowed Origin", async () => {
    const { cookie } = await signIn();
    await postJson(app, "/auth/refresh", { refreshToken: "x" }, cookie).expect(400);
    await request(app.getHttpServer())
      .post("/auth/refresh")
      .set("Content-Type", "application/json")
      .set("Cookie", cookie)
      .send("{}")
      .expect(403);
  });
});
