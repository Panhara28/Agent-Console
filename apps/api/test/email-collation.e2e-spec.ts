import { randomUUID } from "node:crypto";
import { EmailSchema } from "@agent-console/shared";
import { Prisma } from "../src/generated/prisma/client";
import { PrismaService } from "../src/prisma/prisma.service";
import { testConfig } from "./helpers";

/**
 * User.email is utf8mb4_unicode_ci, which equates accented and unaccented letters (and more).
 * The app only accepts normalised, lowercase ASCII emails (EmailSchema), so the collation's
 * equality must be byte equality for every email the app can store or look up. If any assertion
 * here fails, two different accepted emails could reach the same account: stop and switch the
 * column to a binary collation instead of loosening this test.
 */
describe("User.email collation (e2e)", () => {
  let prisma: PrismaService;

  beforeAll(() => {
    prisma = new PrismaService(testConfig().DATABASE_URL);
  });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  it("is the collation this test assumes", async () => {
    const rows = await prisma.$queryRaw<{ collation: string }[]>`
      SELECT COLLATION_NAME AS collation FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'User' AND COLUMN_NAME = 'email'`;
    expect(rows).toEqual([{ collation: "utf8mb4_unicode_ci" }]);
  });

  it("control: the comparison used below does detect collation equality", async () => {
    // Without this, a broken query would pass the checks below vacuously.
    const rows = await prisma.$queryRaw<{ same: bigint | number }[]>`
      SELECT (CONVERT(${"á"} USING utf8mb4) COLLATE utf8mb4_unicode_ci)
           = (CONVERT(${"a"} USING utf8mb4) COLLATE utf8mb4_unicode_ci) AS same`;
    expect(Number(rows[0]?.same)).toBe(1);
  });

  // Every character that can appear in an accepted, normalised email.
  const ALPHABET = [..."abcdefghijklmnopqrstuvwxyz0123456789_'+-.@"];

  it("treats no two different accepted characters as equal", async () => {
    const chars = Prisma.join(
      ALPHABET.map((c) => Prisma.sql`SELECT ${c} AS c`),
      " UNION ALL ",
    );
    const equal = await prisma.$queryRaw<{ a: string; b: string }[]>`
      SELECT x.c AS a, y.c AS b
      FROM (${chars}) x CROSS JOIN (${chars}) y
      WHERE BINARY x.c <> BINARY y.c
        AND (CONVERT(x.c USING utf8mb4) COLLATE utf8mb4_unicode_ci)
          = (CONVERT(y.c USING utf8mb4) COLLATE utf8mb4_unicode_ci)`;
    expect(equal).toEqual([]);
  });

  it("does not ignore any accepted character (e.g. 'a.b' vs 'ab')", async () => {
    // A character the collation ignores would make "a<c>b" equal "ab".
    const pairs = ALPHABET.filter((c) => c !== "@").map((c) => Prisma.sql`SELECT ${`a${c}b`} AS v`);
    const ignored = await prisma.$queryRaw<{ v: string }[]>`
      SELECT v FROM (${Prisma.join(pairs, " UNION ALL ")}) t
      WHERE (CONVERT(v USING utf8mb4) COLLATE utf8mb4_unicode_ci)
          = (CONVERT('ab' USING utf8mb4) COLLATE utf8mb4_unicode_ci)`;
    expect(ignored).toEqual([]);
  });

  it("stores accepted variants as separate accounts, and looks each up exactly", async () => {
    const tag = randomUUID().slice(0, 8);
    const variants = ["a.b", "ab", "a-b", "a_b", "a+b", "a'b", "a--b", "a.-b"].map((local) =>
      EmailSchema.parse(`${local}.${tag}@example.com`),
    );
    for (const email of variants) {
      await prisma.user.create({ data: { email, passwordHash: "x" }, select: { id: true } });
    }
    for (const email of variants) {
      const rows = await prisma.user.findMany({ where: { email }, select: { email: true } });
      expect(rows).toEqual([{ email }]);
    }
    await prisma.user.deleteMany({ where: { email: { in: variants } } });
  });
});
