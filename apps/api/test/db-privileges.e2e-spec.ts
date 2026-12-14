import { randomBytes } from "node:crypto";
import { Prisma } from "../src/generated/prisma/client";
import { appUserGrantStatements } from "../src/database/grants";
import { lockActiveAdmins } from "../src/users/admin-lock";
import { PrismaService } from "../src/prisma/prisma.service";

// Proves the append-only guarantee at the database level: a user restricted by
// appUserGrantStatements() can insert and read AuditLog rows but can't change or delete them.
// Needs a DATABASE_URL user allowed to CREATE USER and GRANT (root in CI and on a local test DB).

const adminUrl = process.env.DATABASE_URL as string;
const database = new URL(adminUrl).pathname.replace(/^\//, "");
// Hex-only values, so the statements below can't be broken by quoting.
const user = `ac_privtest_${randomBytes(6).toString("hex")}`;
const password = randomBytes(16).toString("hex");

// Account-management statements can't use bound parameters for identifiers, so they are built
// with Prisma.raw. Every value is a hex string generated above or comes from
// appUserGrantStatements(), which validates identifiers. Test code only.
function raw(statement: string): Prisma.Sql {
  return Prisma.raw(statement);
}

describe("database privileges for the app user (e2e)", () => {
  let admin: PrismaService;
  let app: PrismaService;

  beforeAll(async () => {
    admin = new PrismaService(adminUrl);
    await admin.$executeRaw(raw(`CREATE USER '${user}'@'%' IDENTIFIED BY '${password}'`));
    for (const statement of appUserGrantStatements({ database, user, host: "%" })) {
      await admin.$executeRaw(raw(statement));
    }
    const appUrl = new URL(adminUrl);
    appUrl.username = user;
    appUrl.password = password;
    app = new PrismaService(appUrl.toString());
  });

  afterAll(async () => {
    await app?.$disconnect();
    await admin?.$executeRaw(raw(`DROP USER IF EXISTS '${user}'@'%'`));
    await admin?.$disconnect();
  });

  it("can insert and read audit rows", async () => {
    const row = await app.auditLog.create({
      data: { actorType: "system", action: "test.db_privileges", targetId: user },
    });
    const found = await app.auditLog.findUnique({ where: { id: row.id } });
    expect(found?.targetId).toBe(user);
  });

  it("can't update or delete audit rows", async () => {
    const row = await app.auditLog.create({
      data: { actorType: "system", action: "test.db_privileges", targetId: user },
    });
    await expect(
      app.auditLog.update({ where: { id: row.id }, data: { action: "tampered" } }),
    ).rejects.toThrow(/denied/i);
    await expect(app.auditLog.delete({ where: { id: row.id } })).rejects.toThrow(/denied/i);
    await expect(app.auditLog.deleteMany({ where: { targetId: user } })).rejects.toThrow(/denied/i);

    const unchanged = await admin.auditLog.findUnique({ where: { id: row.id } });
    expect(unchanged?.action).toBe("test.db_privileges");
  });

  it("can change other tables", async () => {
    const email = `${user}@example.test`;
    const created = await app.user.create({ data: { email, passwordHash: "not-a-real-hash" } });
    await app.user.update({ where: { id: created.id }, data: { role: "operator" } });
    await app.user.delete({ where: { id: created.id } });
    expect(await app.user.findUnique({ where: { email } })).toBeNull();
  });

  it("can lock user rows with SELECT ... FOR UPDATE (the active-admin lock)", async () => {
    const email = `${user}-lock@example.test`;
    const created = await app.user.create({
      data: { email, passwordHash: "not-a-real-hash", role: "admin" },
    });
    try {
      const ids = await app.$transaction((tx) => lockActiveAdmins(tx));
      expect(ids).toContain(created.id);
    } finally {
      await app.user.delete({ where: { id: created.id } });
    }
  });

  it("has no DDL rights", async () => {
    await expect(app.$executeRaw(raw("ALTER TABLE `AuditLog` ADD COLUMN `x` INT"))).rejects.toThrow(
      /denied/i,
    );
  });
});
