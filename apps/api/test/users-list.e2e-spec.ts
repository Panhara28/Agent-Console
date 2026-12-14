import type { INestApplication } from "@nestjs/common";
import request from "supertest";
import { type UserPage, UserPageSchema } from "@agent-console/shared";
import { PrismaService } from "../src/prisma/prisma.service";
import { createTestApp, signedInUser, userWithPassword } from "./helpers";

describe("GET /users (e2e)", () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let adminCookie: string;
  const http = () => request(app.getHttpServer());
  const list = (query = "") => http().get(`/users${query}`).set("Cookie", adminCookie);
  /** Follows the cursor to the end (the test database accumulates users across runs). */
  async function listAll(query: string): Promise<UserPage["items"]> {
    const items: UserPage["items"] = [];
    let cursor: string | null = null;
    do {
      const res = await list(`?limit=100${query}${cursor ? `&cursor=${cursor}` : ""}`).expect(200);
      const page: UserPage = UserPageSchema.parse(res.body);
      items.push(...page.items);
      cursor = page.nextCursor;
    } while (cursor);
    return items;
  }

  beforeAll(async () => {
    app = await createTestApp();
    prisma = app.get(PrismaService);
    adminCookie = (await signedInUser(prisma, "admin")).cookie;
  });

  afterAll(async () => {
    await app.close();
  });

  it("returns 401 without a session", async () => {
    await http().get("/users").expect(401);
  });

  it.each(["viewer", "operator", "approver"] as const)("returns 403 for %s", async (role) => {
    const { cookie } = await signedInUser(prisma, role);
    await http().get("/users").set("Cookie", cookie).expect(403);
  });

  it("lists users for an admin without any password hash", async () => {
    const created = await userWithPassword(prisma, { role: "operator" });
    const res = await list("?limit=100").expect(200);
    const page = UserPageSchema.parse(res.body);
    expect(page.items.length).toBeGreaterThan(0);
    for (const item of page.items)
      expect(Object.keys(item).sort()).toEqual(["createdAt", "disabledAt", "email", "id", "role"]);
    expect(JSON.stringify(res.body)).not.toMatch(/passwordHash|argon2|not-a-real-hash/);
    expect((await listAll("")).map((i) => i.id)).toContain(created.id);
  });

  it("filters by role and by status", async () => {
    const approver = await userWithPassword(prisma, { role: "approver" });
    const disabled = await userWithPassword(prisma, { role: "approver", disabled: true });

    const byRole = await listAll("&role=approver");
    expect(byRole.every((i) => i.role === "approver")).toBe(true);
    expect(byRole.map((i) => i.id)).toEqual(expect.arrayContaining([approver.id, disabled.id]));

    const active = await listAll("&role=approver&status=active");
    expect(active.map((i) => i.id)).toContain(approver.id);
    expect(active.map((i) => i.id)).not.toContain(disabled.id);
    expect(active.every((i) => i.disabledAt === null)).toBe(true);

    const off = await listAll("&role=approver&status=disabled");
    expect(off.map((i) => i.id)).toContain(disabled.id);
    expect(off.map((i) => i.id)).not.toContain(approver.id);
    expect(off.every((i) => i.disabledAt !== null)).toBe(true);
  });

  it("pages in id order with an exclusive cursor and no repeats", async () => {
    // The test database accumulates users, so page through just the ones created here: start
    // from the first of them (the cursor is exclusive) and expect the next four in order.
    const created: string[] = [];
    for (let i = 0; i < 5; i++) created.push((await userWithPassword(prisma)).id);
    created.sort();
    const [first, ...rest] = created as [string, ...string[]];

    const page1 = UserPageSchema.parse((await list(`?limit=2&cursor=${first}`).expect(200)).body);
    expect(page1.items.map((i) => i.id)).toEqual(rest.slice(0, 2));
    expect(page1.nextCursor).toBe(rest[1]);

    const page2 = UserPageSchema.parse(
      (await list(`?limit=2&cursor=${page1.nextCursor}`).expect(200)).body,
    );
    expect(page2.items.map((i) => i.id)).toEqual(rest.slice(2, 4));
    expect(page2.nextCursor).toBeNull();
    expect(page1.items.map((i) => i.id)).not.toContain(first);
  });

  it("rejects a bad cursor, limit, role, status or unknown parameter with 400", async () => {
    for (const q of [
      "?cursor=not-a-uuid",
      "?limit=0",
      "?limit=101",
      "?limit=abc",
      "?role=root",
      "?status=gone",
      "?extra=1",
    ]) {
      await list(q).expect(400);
    }
  });
});
