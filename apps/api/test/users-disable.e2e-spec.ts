import type { INestApplication } from "@nestjs/common";
import { randomUUID } from "node:crypto";
import type Redis from "ioredis";
import request from "supertest";
import { UserSummarySchema } from "@agent-console/shared";
import { PrismaService } from "../src/prisma/prisma.service";
import { UsersService } from "../src/users/users.service";
import {
  clearRedisPrefix,
  createTestApp,
  postJson,
  rateLimitPrefixOf,
  sessionCookieHeader,
  signedInUser,
  testRedis,
  userWithPassword,
} from "./helpers";

describe("POST /users/:id/disable and /enable (e2e)", () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let redis: Redis;
  let admin: { userId: string; cookie: string };
  const http = () => request(app.getHttpServer());
  const disable = (id: string, cookie = admin.cookie) =>
    postJson(app, `/users/${id}/disable`, {}, cookie);
  const enable = (id: string, cookie = admin.cookie) =>
    postJson(app, `/users/${id}/enable`, {}, cookie);
  const rows = (targetId: string, action: string) =>
    prisma.auditLog.findMany({
      where: { targetId, action },
      select: { actorType: true, actorId: true, metadata: true },
    });

  beforeAll(async () => {
    app = await createTestApp();
    prisma = app.get(PrismaService);
    redis = testRedis();
    admin = await signedInUser(prisma, "admin");
  });

  afterAll(async () => {
    await clearRedisPrefix(redis, rateLimitPrefixOf(app));
    await redis.quit();
    await app.close();
  });

  it.each(["disable", "enable"] as const)(
    "%s returns 401 without a session and 403 for viewer, operator and approver",
    async (action) => {
      const target = await signedInUser(prisma, "viewer");
      const send = action === "disable" ? disable : enable;
      await postJson(app, `/users/${target.userId}/${action}`, {}).expect(401);
      for (const role of ["viewer", "operator", "approver"] as const) {
        const { cookie } = await signedInUser(prisma, role);
        await send(target.userId, cookie).expect(403);
      }
      expect(
        await prisma.user.findUnique({
          where: { id: target.userId },
          select: { disabledAt: true },
        }),
      ).toEqual({ disabledAt: null });
    },
  );

  it("disables, revokes every session in one go and audits {sessionsRevoked}", async () => {
    const user = await userWithPassword(prisma, { role: "operator" });
    const first = await postJson(app, "/auth/login", {
      email: user.email,
      password: user.password,
    }).expect(200);
    const second = await postJson(app, "/auth/login", {
      email: user.email,
      password: user.password,
    }).expect(200);
    const cookie = sessionCookieHeader(first);
    const refreshOnly = sessionCookieHeader(second);
    await http().get("/auth/me").set("Cookie", cookie).expect(200);

    const res = await disable(user.id).expect(200);
    const summary = UserSummarySchema.parse(res.body);
    expect(summary.disabledAt).not.toBeNull();
    expect(JSON.stringify(res.body)).not.toMatch(/passwordHash/);

    await http().get("/auth/me").set("Cookie", cookie).expect(401);
    await http().get("/auth/me").set("Cookie", refreshOnly).expect(401);
    await postJson(app, "/auth/refresh", {}, cookie).expect(401);
    await postJson(app, "/auth/refresh", {}, refreshOnly).expect(401);
    expect(await prisma.session.count({ where: { userId: user.id, revokedAt: null } })).toBe(0);
    expect(
      await prisma.session.findMany({
        where: { userId: user.id },
        select: { revokedReason: true },
      }),
    ).toEqual([{ revokedReason: "user_disabled" }, { revokedReason: "user_disabled" }]);
    expect(await rows(user.id, "user.disabled")).toEqual([
      { actorType: "user", actorId: admin.userId, metadata: { sessionsRevoked: 2 } },
    ]);
    await postJson(app, "/auth/login", { email: user.email, password: user.password }).expect(401);
  });

  it("enable lets the user log in again but brings back no old session", async () => {
    const user = await userWithPassword(prisma, { role: "viewer" });
    const login = await postJson(app, "/auth/login", {
      email: user.email,
      password: user.password,
    }).expect(200);
    const oldCookie = sessionCookieHeader(login);
    await disable(user.id).expect(200);

    const res = await enable(user.id).expect(200);
    expect(UserSummarySchema.parse(res.body).disabledAt).toBeNull();
    expect(await rows(user.id, "user.enabled")).toEqual([
      { actorType: "user", actorId: admin.userId, metadata: null },
    ]);

    await http().get("/auth/me").set("Cookie", oldCookie).expect(401);
    await postJson(app, "/auth/refresh", {}, oldCookie).expect(401);
    const again = await postJson(app, "/auth/login", {
      email: user.email,
      password: user.password,
    }).expect(200);
    await http().get("/auth/me").set("Cookie", sessionCookieHeader(again)).expect(200);
  });

  it("is idempotent: repeating either action is a 200 with no extra audit row", async () => {
    const user = await userWithPassword(prisma, { role: "viewer" });
    await enable(user.id).expect(200);
    expect(await rows(user.id, "user.enabled")).toEqual([]);
    await disable(user.id).expect(200);
    await disable(user.id).expect(200);
    expect(await rows(user.id, "user.disabled")).toHaveLength(1);
    await enable(user.id).expect(200);
    await enable(user.id).expect(200);
    expect(await rows(user.id, "user.enabled")).toHaveLength(1);
  });

  it("returns 403 for disabling yourself and writes nothing", async () => {
    await disable(admin.userId).expect(403);
    expect(await rows(admin.userId, "user.disabled")).toEqual([]);
    await http().get("/auth/me").set("Cookie", admin.cookie).expect(200);
  });

  it("returns 404 for an unknown id and 400 for a malformed id or a body with fields", async () => {
    await disable(randomUUID()).expect(404);
    await enable(randomUUID()).expect(404);
    await disable("not-a-uuid").expect(400);
    await enable("not-a-uuid").expect(400);
    const user = await userWithPassword(prisma);
    await postJson(app, `/users/${user.id}/disable`, { extra: true }, admin.cookie).expect(400);
    await postJson(app, `/users/${user.id}/enable`, { extra: true }, admin.cookie).expect(400);
  });

  it("can disable another admin while a second admin remains", async () => {
    const other = await signedInUser(prisma, "admin");
    await disable(other.userId).expect(200);
    await http().get("/users?limit=1").set("Cookie", other.cookie).expect(401);
  });

  it("enable re-checks the actor inside the transaction (demoted or disabled after the guard)", async () => {
    // Over HTTP the guard would refuse these actors; calling the service directly stands in for
    // a request that passed the guard just before the actor lost admin.
    const users = app.get(UsersService);
    const target = await signedInUser(prisma, "viewer", { disabled: true });
    const demoted = await signedInUser(prisma, "viewer");
    const disabledAdmin = await signedInUser(prisma, "admin", { disabled: true });
    for (const actor of [demoted, disabledAdmin]) {
      await expect(users.enable(target.userId, actor.userId, {})).rejects.toMatchObject({
        status: 403,
      });
    }
    const row = await prisma.user.findUniqueOrThrow({
      where: { id: target.userId },
      select: { disabledAt: true },
    });
    expect(row.disabledAt).not.toBeNull();
    expect(
      await prisma.auditLog.count({ where: { targetId: target.userId, action: "user.enabled" } }),
    ).toBe(0);
  });
});
