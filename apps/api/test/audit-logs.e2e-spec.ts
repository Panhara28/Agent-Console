import type { INestApplication } from "@nestjs/common";
import request from "supertest";
import { AuditLogPageSchema } from "@agent-console/shared";
import { AuditService } from "../src/audit/audit.service";
import { PrismaService } from "../src/prisma/prisma.service";
import { createTestApp, signedInUser } from "./helpers";

describe("GET /audit-logs (e2e)", () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let adminCookie: string;
  const http = () => request(app.getHttpServer());

  beforeAll(async () => {
    app = await createTestApp();
    prisma = app.get(PrismaService);
    adminCookie = (await signedInUser(prisma, "admin")).cookie;
    const audit = app.get(AuditService);
    for (let i = 0; i < 3; i++) {
      await audit.record({
        actor: { type: "system", id: "test" },
        action: "user.created",
        userAgent: "should-not-be-listed",
      });
    }
  });

  afterAll(async () => {
    await app.close();
  });

  it("returns 401 without a session", async () => {
    await http().get("/audit-logs").expect(401);
  });

  it.each(["viewer", "operator", "approver"] as const)("returns 403 for %s", async (role) => {
    const { cookie } = await signedInUser(prisma, role);
    await http().get("/audit-logs").set("Cookie", cookie).expect(403);
  });

  it("lists entries newest first for an admin, without user agents", async () => {
    const res = await http().get("/audit-logs?limit=3").set("Cookie", adminCookie).expect(200);
    const page = AuditLogPageSchema.parse(res.body);
    expect(page.items).toHaveLength(3);
    const ids = page.items.map((item) => BigInt(item.id));
    expect([...ids].sort((a, b) => (a > b ? -1 : 1))).toEqual(ids);
    expect(JSON.stringify(res.body)).not.toContain("should-not-be-listed");
    expect(page.items[0]).not.toHaveProperty("userAgent");
  });

  it("pages with nextCursor without repeating rows", async () => {
    const first = AuditLogPageSchema.parse(
      (await http().get("/audit-logs?limit=2").set("Cookie", adminCookie).expect(200)).body,
    );
    expect(first.nextCursor).toBe(first.items[1]?.id);
    const second = AuditLogPageSchema.parse(
      (
        await http()
          .get(`/audit-logs?limit=2&cursor=${first.nextCursor ?? ""}`)
          .set("Cookie", adminCookie)
          .expect(200)
      ).body,
    );
    const firstIds = new Set(first.items.map((i) => i.id));
    expect(second.items.some((i) => firstIds.has(i.id))).toBe(false);
    for (const item of second.items) {
      expect(BigInt(item.id) < BigInt(first.nextCursor ?? "0")).toBe(true);
    }
  });

  it.each(["cursor=abc", "cursor=0", "limit=0", "limit=101", "limit=1&limit=2", "sort=asc"])(
    "rejects ?%s with 400",
    async (query) => {
      await http().get(`/audit-logs?${query}`).set("Cookie", adminCookie).expect(400);
    },
  );
});
