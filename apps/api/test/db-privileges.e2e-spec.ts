import { randomBytes, randomUUID } from "node:crypto";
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

  it("can lock a repository row and write webhook data (the webhook transaction)", async () => {
    const repository = await app.repository.create({
      data: {
        githubRepoId: BigInt(`0x${randomBytes(6).toString("hex")}`),
        installationId: 1n,
        owner: "o",
        name: "r",
        defaultBranch: "main",
      },
    });
    const deliveryId = randomUUID();
    try {
      await app.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT id FROM \`Repository\` WHERE id = ${repository.id} FOR UPDATE`;
        await tx.webhookDelivery.create({
          data: { deliveryId, bodySha256: randomBytes(32).toString("hex"), event: "ping" },
        });
      });
    } finally {
      await app.webhookDelivery.deleteMany({ where: { deliveryId } });
      await app.repository.delete({ where: { id: repository.id } });
    }
  });

  it("can lock the budget row with SELECT ... FOR UPDATE (the daily budgets)", async () => {
    const rows = await app.$transaction(
      (tx) => tx.$queryRaw<{ id: number }[]>`SELECT id FROM \`BudgetLock\` WHERE id = 1 FOR UPDATE`,
    );
    expect(rows).toEqual([{ id: 1 }]);
  });

  it("can insert, complete and delete an idempotency key", async () => {
    const userId = randomUUID();
    const created = await app.idempotencyKey.create({
      data: {
        userId,
        method: "POST",
        route: "/test",
        key: randomUUID(),
        requestHash: randomBytes(32).toString("hex"),
        responseStatus: 0,
        responseBody: {},
        expiresAt: new Date(),
      },
    });
    await app.idempotencyKey.update({ where: { id: created.id }, data: { responseStatus: 201 } });
    expect((await app.idempotencyKey.deleteMany({ where: { userId } })).count).toBe(1);
  });

  it("has no DDL rights", async () => {
    await expect(app.$executeRaw(raw("ALTER TABLE `AuditLog` ADD COLUMN `x` INT"))).rejects.toThrow(
      /denied/i,
    );
  });
});
