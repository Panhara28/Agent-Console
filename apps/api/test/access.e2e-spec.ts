import type { INestApplication } from "@nestjs/common";
import request from "supertest";
import { PrismaService } from "../src/prisma/prisma.service";
import { ProbeModule } from "./fixtures/probe.module";
import { createTestApp, signedInUser } from "./helpers";

describe("deny-by-default access (e2e)", () => {
  let app: INestApplication;
  let prisma: PrismaService;
  const http = () => request(app.getHttpServer());

  beforeAll(async () => {
    app = await createTestApp([ProbeModule]);
    prisma = app.get(PrismaService);
  });

  afterAll(async () => {
    await app.close();
  });

  it("refuses a route without an access rule, even for an admin", async () => {
    const { cookie } = await signedInUser(prisma, "admin");
    await http().get("/probe/no-rule").set("Cookie", cookie).expect(403);
    await http().get("/probe/no-rule").expect(403);
  });

  it("allows public routes anonymously", async () => {
    await http().get("/probe/public").expect(200);
  });

  it("returns 401 for an anonymous user on a protected route", async () => {
    await http().get("/probe/signed-in").expect(401);
    await http().get("/probe/admin").expect(401);
  });

  it("returns 401 for an unknown, expired or revoked session, or a disabled user", async () => {
    await http().get("/probe/signed-in").set("Cookie", "__Host-ac_at=not-a-real-token").expect(401);
    for (const option of ["accessExpired", "revoked", "disabled"] as const) {
      const { cookie } = await signedInUser(prisma, "admin", { [option]: true });
      await http().get("/probe/signed-in").set("Cookie", cookie).expect(401);
    }
  });

  it("returns 403 when the role isn't allowed", async () => {
    const viewer = await signedInUser(prisma, "viewer");
    await http().get("/probe/operator").set("Cookie", viewer.cookie).expect(403);
    const operator = await signedInUser(prisma, "operator");
    await http().get("/probe/admin").set("Cookie", operator.cookie).expect(403);
  });

  it("lets operators, approvers and admins use operator routes", async () => {
    for (const role of ["operator", "approver", "admin"] as const) {
      const { cookie } = await signedInUser(prisma, role);
      await http().get("/probe/operator").set("Cookie", cookie).expect(200);
    }
  });

  it("applies a role change on the next request", async () => {
    const { userId, cookie } = await signedInUser(prisma, "admin");
    await http().get("/probe/admin").set("Cookie", cookie).expect(200);
    await prisma.user.update({ where: { id: userId }, data: { role: "viewer" } });
    await http().get("/probe/admin").set("Cookie", cookie).expect(403);
    const res = await http().get("/probe/signed-in").set("Cookie", cookie).expect(200);
    expect(res.body).toEqual({ role: "viewer" });
  });
});
