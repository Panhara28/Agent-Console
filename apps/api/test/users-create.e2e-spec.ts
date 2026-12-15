import type { INestApplication } from "@nestjs/common";
import { randomUUID } from "node:crypto";
import type Redis from "ioredis";
import { UserSummarySchema } from "@agent-console/shared";
import { PasswordService } from "../src/auth/password.service";
import { PrismaService } from "../src/prisma/prisma.service";
import {
  clearRedisPrefix,
  createTestApp,
  postJson,
  rateLimitPrefixOf,
  signedInUser,
  testRedis,
} from "./helpers";

describe("POST /users (e2e)", () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let redis: Redis;
  let admin: { userId: string; cookie: string };
  const create = (body: object, cookie = admin.cookie) => postJson(app, "/users", body, cookie);
  const goodPassword = () => `pw-${randomUUID()}`;
  const newEmail = () => `${randomUUID()}@Example.Test`;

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

  const auditRows = (targetId: string) =>
    prisma.auditLog.findMany({
      where: { targetId, action: "user.created" },
      select: { actorType: true, actorId: true, metadata: true },
    });

  it("returns 401 without a session and 403 for viewer, operator and approver", async () => {
    const body = { email: newEmail(), role: "viewer", password: goodPassword() };
    await postJson(app, "/users", body).expect(401);
    for (const role of ["viewer", "operator", "approver"] as const) {
      const { cookie } = await signedInUser(prisma, role);
      await create(body, cookie).expect(403);
    }
    expect(await prisma.user.count({ where: { email: body.email.toLowerCase() } })).toBe(0);
  });

  it("creates a user with a normalised email, audits it and lets them log in", async () => {
    const password = goodPassword();
    const email = newEmail();
    const res = await create({ email: `  ${email}  `, role: "operator", password }).expect(201);
    const summary = UserSummarySchema.parse(res.body);
    expect(summary).toMatchObject({
      email: email.toLowerCase(),
      role: "operator",
      disabledAt: null,
    });
    expect(JSON.stringify(res.body)).not.toMatch(/passwordHash|argon2/);

    const stored = await prisma.user.findUnique({
      where: { id: summary.id },
      select: { email: true, passwordHash: true, mustChangePassword: true },
    });
    expect(stored?.mustChangePassword).toBe(true);
    expect(stored?.email).toBe(email.toLowerCase());
    expect(stored?.passwordHash).toMatch(/^\$argon2id\$/);

    const rows = await auditRows(summary.id);
    expect(rows).toEqual([
      {
        actorType: "user",
        actorId: admin.userId,
        metadata: { role: "operator", changeRequired: true },
      },
    ]);

    const login = await postJson(app, "/auth/login", { email, password }).expect(200);
    expect(login.body).toEqual({
      id: summary.id,
      email: email.toLowerCase(),
      role: "operator",
      mustChangePassword: true,
    });
  });

  it("refuses a duplicate in any spelling with 409 and writes nothing", async () => {
    const local = randomUUID();
    const first = await create({
      email: `${local}@example.test`,
      role: "viewer",
      password: goodPassword(),
    }).expect(201);
    const before = await prisma.user.count();
    const auditBefore = await prisma.auditLog.count({ where: { action: "user.created" } });
    const spellings = [
      `${local}@example.test`,
      `${local.toUpperCase()}@EXAMPLE.TEST`,
      `  ${local}@example.test  `,
      // Fullwidth letters in the domain normalise to the same address (NFKC).
      `${local}@ｅｘａｍｐｌｅ.test`,
    ];
    for (const email of spellings) {
      const res = await create({ email, role: "admin", password: goodPassword() }).expect(409);
      expect(JSON.stringify(res.body)).not.toContain(local);
    }
    expect(await prisma.user.count()).toBe(before);
    expect(await prisma.auditLog.count({ where: { action: "user.created" } })).toBe(auditBefore);
    expect(
      await prisma.user.findUnique({ where: { id: first.body.id }, select: { role: true } }),
    ).toEqual({ role: "viewer" });
  });

  it("answers 409 (not 500) when two creates for one email race", async () => {
    const email = newEmail();
    const results = await Promise.all(
      [1, 2, 3].map(() => create({ email, role: "viewer", password: goodPassword() })),
    );
    expect(results.map((r) => r.status).sort()).toEqual([201, 409, 409]);
    expect(await prisma.user.count({ where: { email: email.toLowerCase() } })).toBe(1);
  });

  it("rejects weak passwords, unknown fields, bad roles and bad emails with 400", async () => {
    const ok = { email: newEmail(), role: "viewer", password: goodPassword() };
    const bodies: object[] = [
      { ...ok, password: "short" },
      { ...ok, password: "x".repeat(129) },
      { ...ok, extra: true },
      { ...ok, role: "root" },
      { ...ok, email: "not-an-email" },
      { ...ok, email: `josé-${randomUUID()}@example.test` },
      { email: ok.email, role: ok.role },
      {},
    ];
    for (const body of bodies) await create(body).expect(400);
    expect(await prisma.user.count({ where: { email: ok.email.toLowerCase() } })).toBe(0);
  });

  it("never puts the password in the response or in audit metadata", async () => {
    const password = `canary-${randomUUID()}`;
    const res = await create({ email: newEmail(), role: "viewer", password }).expect(201);
    expect(JSON.stringify(res.body)).not.toContain(password);
    const rows = await prisma.auditLog.findMany({
      where: { targetId: res.body.id },
      select: { metadata: true, ip: true, userAgent: true },
    });
    expect(JSON.stringify(rows)).not.toContain(password);
  });

  it("refuses with 403 if the admin is demoted while the password is being hashed", async () => {
    // The access guard passed before the argon2 work; the transaction must re-check the actor.
    const actor = await signedInUser(prisma, "admin");
    const email = newEmail();
    const realHash = PasswordService.prototype.hash;
    const spy = jest.spyOn(PasswordService.prototype, "hash").mockImplementation(async function (
      this: PasswordService,
      password: string,
    ) {
      await prisma.user.update({ where: { id: actor.userId }, data: { role: "viewer" } });
      return realHash.call(this, password);
    });
    try {
      await create({ email, role: "admin", password: goodPassword() }, actor.cookie).expect(403);
    } finally {
      spy.mockRestore();
    }
    expect(await prisma.user.count({ where: { email: email.toLowerCase() } })).toBe(0);
    expect(
      await prisma.auditLog.count({ where: { actorId: actor.userId, action: "user.created" } }),
    ).toBe(0);
  });

  it("refuses with 403 if the admin is disabled while the password is being hashed", async () => {
    const actor = await signedInUser(prisma, "admin");
    const email = newEmail();
    const realHash = PasswordService.prototype.hash;
    const spy = jest.spyOn(PasswordService.prototype, "hash").mockImplementation(async function (
      this: PasswordService,
      password: string,
    ) {
      await prisma.user.update({ where: { id: actor.userId }, data: { disabledAt: new Date() } });
      return realHash.call(this, password);
    });
    try {
      await create({ email, role: "viewer", password: goodPassword() }, actor.cookie).expect(403);
    } finally {
      spy.mockRestore();
    }
    expect(await prisma.user.count({ where: { email: email.toLowerCase() } })).toBe(0);
  });
});
