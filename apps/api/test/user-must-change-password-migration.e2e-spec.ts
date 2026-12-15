import { randomUUID } from "node:crypto";
import { PrismaService } from "../src/prisma/prisma.service";
import { testConfig } from "./helpers";

/**
 * Migration 20261215003217_user_must_change_password: the column is NOT NULL with a default of
 * false, so code from before the migration (which never mentions it) keeps inserting rows that
 * read false, and the change was metadata-only (ALGORITHM=INSTANT).
 */
describe("User.mustChangePassword migration (e2e)", () => {
  let prisma: PrismaService;

  beforeAll(() => {
    prisma = new PrismaService(testConfig().DATABASE_URL);
  });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  it("is a NOT NULL tinyint(1) defaulting to 0", async () => {
    const rows = await prisma.$queryRaw<{ type: string; nullable: string; dflt: string | null }[]>`
      SELECT COLUMN_TYPE AS type, IS_NULLABLE AS nullable, COLUMN_DEFAULT AS dflt
      FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'User' AND COLUMN_NAME = 'mustChangePassword'`;
    expect(rows).toEqual([{ type: "tinyint(1)", nullable: "NO", dflt: "0" }]);
  });

  it("gives false to a row inserted without the column, as the previous app version does", async () => {
    const id = randomUUID();
    await prisma.$executeRaw`
      INSERT INTO \`User\` (id, email, passwordHash, role, updatedAt)
      VALUES (${id}, ${`${randomUUID()}@example.test`}, 'x', 'viewer', NOW(3))`;
    const user = await prisma.user.findUniqueOrThrow({
      where: { id },
      select: { mustChangePassword: true },
    });
    expect(user.mustChangePassword).toBe(false);
    await prisma.user.delete({ where: { id } });
  });

  // Smoke check only: any earlier instant column change on User would also satisfy it. The real
  // guarantee is that MySQL refuses ALGORITHM=INSTANT rather than rebuilding the table.
  it("was added instantly: InnoDB recorded a new row version instead of rebuilding the table", async () => {
    const rows = await prisma.$queryRaw<{ versions: bigint | number }[]>`
      SELECT TOTAL_ROW_VERSIONS AS versions FROM information_schema.INNODB_TABLES
      WHERE NAME = CONCAT(DATABASE(), '/User')`;
    expect(Number(rows[0]?.versions)).toBeGreaterThanOrEqual(1);
  });
});
