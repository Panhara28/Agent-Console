import type { INestApplication } from "@nestjs/common";
import { randomUUID } from "node:crypto";
import request from "supertest";
import { type Role, UserSummarySchema } from "@agent-console/shared";
import { lockActiveAdmins } from "../src/users/admin-lock";
import { PrismaService } from "../src/prisma/prisma.service";
import { createTestApp, isolateActiveAdmins, sendJson, signedInUser } from "./helpers";

describe("PATCH /users/:id/role (e2e)", () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let admin: { userId: string; cookie: string };
  const http = () => request(app.getHttpServer());
  const patch = (id: string, body: object, cookie = admin.cookie) =>
    sendJson(app, "patch", `/users/${id}/role`, body, cookie);
  const rows = (targetId: string) =>
    prisma.auditLog.findMany({
      where: { targetId, action: "user.role_changed" },
      select: { actorType: true, actorId: true, metadata: true },
    });

  beforeAll(async () => {
    app = await createTestApp();
    prisma = app.get(PrismaService);
    admin = await signedInUser(prisma, "admin");
  });

  afterAll(async () => {
    await app.close();
  });

  it("returns 401 without a session and 403 for viewer, operator and approver", async () => {
    const target = await signedInUser(prisma, "viewer");
    await sendJson(app, "patch", `/users/${target.userId}/role`, { role: "admin" }).expect(401);
    for (const role of ["viewer", "operator", "approver"] as const) {
      const { cookie } = await signedInUser(prisma, role);
      await patch(target.userId, { role: "admin" }, cookie).expect(403);
    }
    expect(
      await prisma.user.findUnique({ where: { id: target.userId }, select: { role: true } }),
    ).toEqual({ role: "viewer" });
  });

  it("changes the role, audits {from,to} and applies it on the next request with the same cookie", async () => {
    const target = await signedInUser(prisma, "viewer");
    await http().get("/users").set("Cookie", target.cookie).expect(403);

    const res = await patch(target.userId, { role: "admin" }).expect(200);
    expect(UserSummarySchema.parse(res.body)).toMatchObject({ id: target.userId, role: "admin" });
    expect(JSON.stringify(res.body)).not.toMatch(/passwordHash/);
    expect(await rows(target.userId)).toEqual([
      { actorType: "user", actorId: admin.userId, metadata: { from: "viewer", to: "admin" } },
    ]);

    // Same cookie, no new login: the role is read from the database on every request.
    await http().get("/users?limit=1").set("Cookie", target.cookie).expect(200);
  });

  it("a demoted admin's next request to an admin route gets 403, and their session survives", async () => {
    const target = await signedInUser(prisma, "admin");
    await http().get("/users?limit=1").set("Cookie", target.cookie).expect(200);
    await patch(target.userId, { role: "operator" }).expect(200);
    await http().get("/users?limit=1").set("Cookie", target.cookie).expect(403);
    await http().get("/auth/me").set("Cookie", target.cookie).expect(200);
    expect(await prisma.session.count({ where: { userId: target.userId, revokedAt: null } })).toBe(
      1,
    );
  });

  it("returns 403 for a change to your own role and writes nothing", async () => {
    await patch(admin.userId, { role: "viewer" }).expect(403);
    await patch(admin.userId, { role: "admin" }).expect(403);
    expect(await rows(admin.userId)).toEqual([]);
    expect(
      await prisma.user.findUnique({ where: { id: admin.userId }, select: { role: true } }),
    ).toEqual({ role: "admin" });
  });

  it("returns 404 for an unknown id and 400 for a malformed id", async () => {
    await patch(randomUUID(), { role: "viewer" }).expect(404);
    await patch("not-a-uuid", { role: "viewer" }).expect(400);
  });

  it("returns 400 for a bad role or unknown fields", async () => {
    const target = await signedInUser(prisma, "viewer");
    for (const body of [{ role: "root" }, {}, { role: "admin", extra: 1 }, { role: ["admin"] }]) {
      await patch(target.userId, body).expect(400);
    }
    expect(await rows(target.userId)).toEqual([]);
  });

  it("is a 200 with no audit row when the role is already set", async () => {
    const target = await signedInUser(prisma, "approver");
    const res = await patch(target.userId, { role: "approver" }).expect(200);
    expect(res.body).toMatchObject({ id: target.userId, role: "approver" });
    expect(await rows(target.userId)).toEqual([]);
  });

  it("changes any role to any other", async () => {
    const target = await signedInUser(prisma, "viewer");
    const sequence: Role[] = ["operator", "approver", "admin", "viewer"];
    for (const role of sequence) {
      await patch(target.userId, { role }).expect(200);
    }
    expect((await rows(target.userId)).map((r) => r.metadata)).toEqual([
      { from: "viewer", to: "operator" },
      { from: "operator", to: "approver" },
      { from: "approver", to: "admin" },
      { from: "admin", to: "viewer" },
    ]);
  });

  describe("last active admin", () => {
    it("refuses with 409 when the only other admin was demoted while the request waited", async () => {
      const a = await signedInUser(prisma, "admin");
      const b = await signedInUser(prisma, "admin");
      await isolateActiveAdmins(prisma, [a.userId, b.userId]);

      // Hold the admin lock, as a concurrent role change would, and send B's request for A.
      let release!: () => void;
      const held = new Promise<void>((resolve) => (release = resolve));
      let locked!: () => void;
      const lockTaken = new Promise<void>((resolve) => (locked = resolve));
      const holder = prisma.$transaction(
        async (tx) => {
          await lockActiveAdmins(tx);
          locked();
          await held;
          // The "winner" removes B (the request's actor) before committing.
          await tx.user.update({ where: { id: b.userId }, data: { role: "viewer" } });
        },
        { timeout: 20_000 },
      );
      await lockTaken;
      let status: number | undefined;
      const pending = patch(a.userId, { role: "viewer" }, b.cookie).then((res) => {
        status = res.status;
      });
      await new Promise((resolve) => setTimeout(resolve, 500));
      expect(status).toBeUndefined();
      release();
      await holder;
      await pending;
      expect(status).toBe(409);
      expect(
        await prisma.user.findUnique({ where: { id: a.userId }, select: { role: true } }),
      ).toEqual({ role: "admin" });
      expect(await rows(a.userId)).toEqual([]);
    });
  });
});
