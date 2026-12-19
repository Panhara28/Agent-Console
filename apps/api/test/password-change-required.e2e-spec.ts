import { type INestApplication, RequestMethod } from "@nestjs/common";
import { DiscoveryService, MetadataScanner, Reflector } from "@nestjs/core";
import { ModulesContainer } from "@nestjs/core/injector/modules-container";
import { randomUUID } from "node:crypto";
import type Redis from "ioredis";
import request from "supertest";
import { MeResponseSchema, PasswordChangeRequiredErrorSchema } from "@agent-console/shared";
import { type RouteInfo, listRoutes } from "../src/access/route-rules";
import { PrismaService } from "../src/prisma/prisma.service";
import {
  clearRedisPrefix,
  createTestApp,
  postJson,
  rateLimitPrefixOf,
  sendJson,
  sessionCookieHeader,
  signedInUser,
  testRedis,
  userWithPassword,
} from "./helpers";

const ROLES = ["viewer", "operator", "approver", "admin"] as const;
const BLOCKED_BODY = {
  statusCode: 403,
  error: "Forbidden",
  message: "Password change required",
  code: "password_change_required",
};
/** The only routes a pending password change may use (besides the @Public() ones). */
const ALLOWED_WHILE_PENDING = ["AuthController.changePassword", "AuthController.me"];

describe("sessions with a pending password change (e2e)", () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let redis: Redis;
  let routes: RouteInfo[];
  const http = () => request(app.getHttpServer());

  beforeAll(async () => {
    app = await createTestApp();
    prisma = app.get(PrismaService);
    redis = testRedis();
    routes = listRoutes(
      new DiscoveryService(app.get(ModulesContainer)),
      new MetadataScanner(),
      new Reflector(),
    );
  });

  afterAll(async () => {
    await clearRedisPrefix(redis, rateLimitPrefixOf(app));
    await redis.quit();
    await app.close();
  });

  /** Calls a route the way a client would: valid Origin, JSON, a random id for ":id". */
  function call(route: RouteInfo, cookie: string) {
    const path = route.path.replace(/:\w+/g, () => randomUUID());
    switch (route.method) {
      case RequestMethod.GET:
        return http().get(path).set("Cookie", cookie);
      case RequestMethod.POST:
        return sendJson(app, "post", path, {}, cookie);
      case RequestMethod.PATCH:
        return sendJson(app, "patch", path, {}, cookie);
      case RequestMethod.PUT:
        return sendJson(app, "put", path, {}, cookie);
      case RequestMethod.DELETE:
        return sendJson(app, "delete", path, {}, cookie);
      default:
        throw new Error(`${route.route}: the sweep doesn't know how to call this method`);
    }
  }

  // Worker routes never look at a session: see "refuses every session" below.
  const protectedRoutes = () =>
    routes.filter((r) => r.rule?.kind !== "public" && r.rule?.kind !== "worker");
  const label = (r: RouteInfo) => `${RequestMethod[r.method]} ${r.path} (${r.route})`;
  const flagOf = async (id: string) =>
    (await prisma.user.findUniqueOrThrow({ where: { id }, select: { mustChangePassword: true } }))
      .mustChangePassword;

  describe("route discovery", () => {
    it("finds at least the routes the sweep has to cover", () => {
      const found = new Set(routes.map((r) => `${RequestMethod[r.method]} ${r.path}`));
      for (const expected of [
        "GET /users",
        "POST /users",
        "PATCH /users/:id/role",
        "POST /users/:id/disable",
        "POST /users/:id/enable",
        "GET /audit-logs",
        "GET /auth/me",
        "POST /auth/password",
        "POST /auth/login",
        "POST /auth/refresh",
        "POST /auth/logout",
      ]) {
        expect(found).toContain(expected);
      }
      expect(protectedRoutes().length).toBeGreaterThanOrEqual(8);
    });
  });

  describe.each(ROLES)("a flagged %s", (role) => {
    it("gets exactly the password_change_required 403 on every protected route except me and password", async () => {
      const { cookie } = await signedInUser(prisma, role, { mustChangePassword: true });
      const blocked: string[] = [];
      const reachable: string[] = [];
      for (const route of protectedRoutes()) {
        const res = await call(route, cookie);
        if (res.status === 403 && res.body?.code === "password_change_required") {
          expect(PasswordChangeRequiredErrorSchema.parse(res.body)).toEqual(BLOCKED_BODY);
          expect(res.body).toStrictEqual(BLOCKED_BODY);
          blocked.push(route.route);
        } else {
          reachable.push(`${label(route)} -> ${res.status}`);
        }
      }
      // Anything not blocked must be the two routes that are allowed, and nothing else.
      const allowedLabels = routes
        .filter((r) => ALLOWED_WHILE_PENDING.includes(r.route))
        .map(label)
        .sort();
      expect(allowedLabels).toHaveLength(ALLOWED_WHILE_PENDING.length);
      expect(reachable.map((r) => r.replace(/ -> \d+$/, "")).sort()).toEqual(allowedLabels);
      expect(blocked.length).toBe(protectedRoutes().length - ALLOWED_WHILE_PENDING.length);
    });

    it("can read /auth/me (200, flag true) and reach POST /auth/password", async () => {
      const { cookie } = await signedInUser(prisma, role, { mustChangePassword: true });
      const me = await http().get("/auth/me").set("Cookie", cookie).expect(200);
      expect(MeResponseSchema.parse(me.body).mustChangePassword).toBe(true);
      // An empty body fails validation (400): the request got past the access guard.
      await postJson(app, "/auth/password", {}, cookie).expect(400);
    });
  });

  it("the worker's routes refuse every session, flagged or not", async () => {
    const workerRoutes = routes.filter((r) => r.rule?.kind === "worker");
    expect(workerRoutes).toHaveLength(4);
    for (const mustChangePassword of [true, false]) {
      const { cookie } = await signedInUser(prisma, "admin", { mustChangePassword });
      for (const route of workerRoutes) expect((await call(route, cookie)).status).toBe(401);
    }
  });

  it("control: an unflagged admin is never answered with password_change_required", async () => {
    const { cookie } = await signedInUser(prisma, "admin");
    for (const route of protectedRoutes()) {
      const res = await call(route, cookie);
      expect({
        route: label(route),
        blocked: res.body?.code === "password_change_required",
      }).toEqual({ route: label(route), blocked: false });
      expect(res.status).not.toBe(401);
    }
  });

  it("refresh and logout keep working for a flagged session, which stays restricted", async () => {
    const user = await userWithPassword(prisma, { role: "operator", mustChangePassword: true });
    const login = await postJson(app, "/auth/login", {
      email: user.email,
      password: user.password,
    }).expect(200);
    expect(login.body.mustChangePassword).toBe(true);
    const first = sessionCookieHeader(login);
    await http().get("/users").set("Cookie", first).expect(403);

    const refreshed = await postJson(app, "/auth/refresh", {}, first).expect(204);
    const second = sessionCookieHeader(refreshed);
    const me = await http().get("/auth/me").set("Cookie", second).expect(200);
    expect(me.body.mustChangePassword).toBe(true);
    const blocked = await http().get("/audit-logs").set("Cookie", second).expect(403);
    expect(blocked.body).toStrictEqual(BLOCKED_BODY);

    await postJson(app, "/auth/logout", {}, second).expect(204);
    await http().get("/auth/me").set("Cookie", second).expect(401);
  });

  it("journey: admin creates a user, who is restricted until they change the password", async () => {
    const admin = await signedInUser(prisma, "admin");
    const email = `${randomUUID()}@example.test`;
    const initial = `initial-${randomUUID()}`;
    const created = await postJson(
      app,
      "/users",
      { email, role: "operator", password: initial },
      admin.cookie,
    ).expect(201);

    const login = await postJson(app, "/auth/login", { email, password: initial }).expect(200);
    expect(MeResponseSchema.parse(login.body).mustChangePassword).toBe(true);
    const restricted = sessionCookieHeader(login);
    const denied = await http().get("/users").set("Cookie", restricted).expect(403);
    expect(denied.body).toStrictEqual(BLOCKED_BODY);

    // The initial password can't be reused as the new one.
    await postJson(
      app,
      "/auth/password",
      { currentPassword: initial, newPassword: initial },
      restricted,
    ).expect(400);
    expect(await flagOf(created.body.id)).toBe(true);

    const fresh = `fresh-${randomUUID()}`;
    const changed = await postJson(
      app,
      "/auth/password",
      { currentPassword: initial, newPassword: fresh },
      restricted,
    ).expect(204);
    await http().get("/auth/me").set("Cookie", restricted).expect(401);
    const open = sessionCookieHeader(changed);
    const me = await http().get("/auth/me").set("Cookie", open).expect(200);
    expect(me.body.mustChangePassword).toBe(false);
    // No longer restricted: now only the role decides (an operator isn't an admin).
    const afterwards = await http().get("/users").set("Cookie", open);
    expect(afterwards.status).toBe(403);
    expect(afterwards.body.code).toBeUndefined();
  });

  it("journey: a flagged admin is unrestricted after changing the password", async () => {
    const admin = await userWithPassword(prisma, { role: "admin", mustChangePassword: true });
    const login = await postJson(app, "/auth/login", {
      email: admin.email,
      password: admin.password,
    }).expect(200);
    const old = sessionCookieHeader(login);
    await http().get("/users").set("Cookie", old).expect(403);

    const changed = await postJson(
      app,
      "/auth/password",
      { currentPassword: admin.password, newPassword: `fresh-${randomUUID()}` },
      old,
    ).expect(204);
    await http().get("/users").set("Cookie", old).expect(401);
    await http().get("/users").set("Cookie", sessionCookieHeader(changed)).expect(200);
    expect(await flagOf(admin.id)).toBe(false);
  });

  it("a flagged admin can't create, change, disable, enable or read audit logs, and nothing is written", async () => {
    const admin = await userWithPassword(prisma, { role: "admin", mustChangePassword: true });
    const login = await postJson(app, "/auth/login", {
      email: admin.email,
      password: admin.password,
    }).expect(200);
    const cookie = sessionCookieHeader(login);
    const target = await userWithPassword(prisma, { role: "viewer" });
    const newEmail = `${randomUUID()}@example.test`;

    const auditBefore = await prisma.auditLog.count({ where: { actorId: admin.id } });
    const usersBefore = await prisma.user.count({ where: { email: newEmail } });
    const attempts = [
      http().get("/users").set("Cookie", cookie),
      http().get("/audit-logs").set("Cookie", cookie),
      sendJson(
        app,
        "post",
        "/users",
        { email: newEmail, role: "viewer", password: `pw-${randomUUID()}` },
        cookie,
      ),
      sendJson(app, "patch", `/users/${target.id}/role`, { role: "admin" }, cookie),
      sendJson(app, "post", `/users/${target.id}/disable`, {}, cookie),
      sendJson(app, "post", `/users/${target.id}/enable`, {}, cookie),
    ];
    for (const attempt of attempts) {
      const res = await attempt;
      expect(res.status).toBe(403);
      expect(res.body).toStrictEqual(BLOCKED_BODY);
    }
    expect(await prisma.auditLog.count({ where: { actorId: admin.id } })).toBe(auditBefore);
    expect(await prisma.user.count({ where: { email: newEmail } })).toBe(usersBefore);
    expect(
      await prisma.user.findUniqueOrThrow({
        where: { id: target.id },
        select: { role: true, disabledAt: true },
      }),
    ).toEqual({ role: "viewer", disabledAt: null });
  });

  it("role change, disable and enable don't touch the flag; a re-enabled flagged user stays restricted", async () => {
    const admin = await signedInUser(prisma, "admin");
    const user = await userWithPassword(prisma, { role: "viewer", mustChangePassword: true });
    const asAdmin = (path: string, body: object = {}) => postJson(app, path, body, admin.cookie);

    await sendJson(
      app,
      "patch",
      `/users/${user.id}/role`,
      { role: "operator" },
      admin.cookie,
    ).expect(200);
    expect(await flagOf(user.id)).toBe(true);
    await asAdmin(`/users/${user.id}/disable`).expect(200);
    expect(await flagOf(user.id)).toBe(true);
    await asAdmin(`/users/${user.id}/enable`).expect(200);
    expect(await flagOf(user.id)).toBe(true);

    const login = await postJson(app, "/auth/login", {
      email: user.email,
      password: user.password,
    }).expect(200);
    expect(login.body.mustChangePassword).toBe(true);
    const res = await http().get("/users").set("Cookie", sessionCookieHeader(login)).expect(403);
    expect(res.body).toStrictEqual(BLOCKED_BODY);
  });
});
