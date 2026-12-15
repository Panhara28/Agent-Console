import { randomUUID } from "node:crypto";
import { PrismaService } from "../src/prisma/prisma.service";
import { lockActiveAdmins } from "../src/users/admin-lock";
import { isolateActiveAdmins, signedInUser, testConfig } from "./helpers";

/**
 * The active-admin lock must lock the admin rows, not the whole User table. Before the
 * User(role, disabledAt) index, the same query scanned and X-locked every row of the clustered
 * index (7,089 record locks with 7,020 users and 1 active admin, measured locally); with it,
 * InnoDB locks only the matching index range and those rows. Reads the transaction's own locks
 * from performance_schema.data_locks (the e2e database user is root).
 */
describe("active-admin lock scope (e2e)", () => {
  let prisma: PrismaService;

  beforeAll(() => {
    prisma = new PrismaService(testConfig().DATABASE_URL);
  });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  it("uses the User(role, disabledAt) index, with no filesort", async () => {
    const plan = await prisma.$queryRaw<
      { key: string | null; type: string; Extra: string | null }[]
    >`
      EXPLAIN SELECT id FROM \`User\` WHERE role = 'admin' AND disabledAt IS NULL ORDER BY id FOR UPDATE`;
    expect(plan).toHaveLength(1);
    expect(plan[0]).toMatchObject({ key: "User_role_disabledAt_idx", type: "ref" });
    expect(plan[0]?.Extra ?? "").not.toMatch(/filesort/i);
  });

  it("locks only the active admins' rows, however many other users exist", async () => {
    const admins = [await signedInUser(prisma, "admin"), await signedInUser(prisma, "admin")];
    await isolateActiveAdmins(
      prisma,
      admins.map((a) => a.userId),
    );
    // Plenty of rows that must stay unlocked: other roles and a disabled admin.
    await prisma.user.createMany({
      data: [
        ...Array.from({ length: 60 }, (_, i) => ({
          email: `${randomUUID()}@example.test`,
          passwordHash: "x",
          role: (["viewer", "operator", "approver"] as const)[i % 3],
        })),
        {
          email: `${randomUUID()}@example.test`,
          passwordHash: "x",
          role: "admin",
          disabledAt: new Date(),
        },
      ],
    });
    const totalUsers = await prisma.user.count();

    const locks = await prisma.$transaction(async (tx) => {
      const locked = await lockActiveAdmins(tx);
      expect([...locked].sort()).toEqual(admins.map((a) => a.userId).sort());
      return tx.$queryRaw<{ index_name: string; lock_mode: string; lock_data: string }[]>`
        SELECT INDEX_NAME AS index_name, LOCK_MODE AS lock_mode, LOCK_DATA AS lock_data
        FROM performance_schema.data_locks
        WHERE OBJECT_SCHEMA = DATABASE() AND OBJECT_NAME = 'User' AND LOCK_TYPE = 'RECORD'
          AND ENGINE_TRANSACTION_ID = (
            SELECT trx_id FROM information_schema.innodb_trx
            WHERE trx_mysql_thread_id = CONNECTION_ID())`;
    });

    const primary = locks.filter((l) => l.index_name === "PRIMARY");
    const secondary = locks.filter((l) => l.index_name === "User_role_disabledAt_idx");
    // Row locks: exactly the two admins, record-only (no gap locks on the clustered index).
    expect(primary.map((l) => l.lock_data.replace(/'/g, "")).sort()).toEqual(
      admins.map((a) => a.userId).sort(),
    );
    expect(new Set(primary.map((l) => l.lock_mode))).toEqual(new Set(["X,REC_NOT_GAP"]));
    // Index locks: only inside the admin part of the index (role is an ENUM stored by position,
    // admin = 4), or the supremum record that ends it. Their number isn't fixed: entries other
    // tests left delete-marked and not yet purged are locked too, but they are still admin
    // entries, never another role's.
    expect(secondary.length).toBeGreaterThanOrEqual(2);
    const outsideAdminRange = secondary.filter(
      (lock) => lock.lock_data !== "supremum pseudo-record" && !lock.lock_data.startsWith("4, "),
    );
    expect(outsideAdminRange).toEqual([]);
    expect(locks.length).toBeLessThan(totalUsers);
    expect(
      locks.filter((l) => !["PRIMARY", "User_role_disabledAt_idx"].includes(l.index_name)),
    ).toEqual([]);
  });
});
