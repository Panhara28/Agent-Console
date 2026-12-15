import { randomUUID } from "node:crypto";
import { PasswordService } from "../src/auth/password.service";
import { PrismaService } from "../src/prisma/prisma.service";
import { createAdmin, CreateAdminError, parseCreateAdminEnv } from "../src/users/create-admin";
import { testConfig } from "./helpers";

describe("create-admin (e2e)", () => {
  let prisma: PrismaService;
  const passwords = new PasswordService();
  const password = "a long enough admin password";

  beforeAll(() => {
    prisma = new PrismaService(testConfig().DATABASE_URL);
  });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  const email = () => `admin-${randomUUID().slice(0, 8)}@example.com`;

  it("creates an admin with an argon2id hash and one user.created audit row", async () => {
    const address = email();
    const { id } = await createAdmin(prisma, passwords, { email: address, password });

    const user = await prisma.user.findUniqueOrThrow({ where: { id } });
    expect(user).toMatchObject({
      email: address,
      role: "admin",
      disabledAt: null,
      mustChangePassword: false,
    });
    await expect(passwords.verify(user.passwordHash, password)).resolves.toBe(true);

    const rows = await prisma.auditLog.findMany({
      where: { action: "user.created", targetId: id },
    });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      actorType: "system",
      actorId: "cli:create-admin",
      targetType: "user",
      metadata: { role: "admin", changeRequired: false },
    });
  });

  it("stores the normalised email, so a fullwidth spelling becomes the plain address", async () => {
    const address = email();
    const fullwidth = address
      .toUpperCase()
      .replace(/[!-~]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 0xfee0));
    const { id } = await createAdmin(prisma, passwords, { email: fullwidth, password });
    const user = await prisma.user.findUniqueOrThrow({ where: { id } });
    expect(user.email).toBe(address);
  });

  it("refuses an email that's already used, in any spelling, and writes nothing", async () => {
    const address = email();
    await createAdmin(prisma, passwords, { email: address, password });
    const before = await prisma.auditLog.count({ where: { action: "user.created" } });
    for (const variant of [address, address.toUpperCase(), ` ${address} `]) {
      await expect(createAdmin(prisma, passwords, { email: variant, password })).rejects.toThrow(
        CreateAdminError,
      );
    }
    expect(await prisma.auditLog.count({ where: { action: "user.created" } })).toBe(before);
    expect(await prisma.user.count({ where: { email: address } })).toBe(1);
  });

  it("refuses an email outside the shared EmailSchema even when called directly", async () => {
    const before = await prisma.user.count();
    await expect(
      createAdmin(prisma, passwords, {
        email: `admín-${randomUUID().slice(0, 8)}@example.com`,
        password,
      }),
    ).rejects.toThrow("ADMIN_EMAIL: must be an email address");
    expect(await prisma.user.count()).toBe(before);
  });

  describe("environment", () => {
    const base = { DATABASE_URL: "mysql://u:p@127.0.0.1:3306/x", ADMIN_EMAIL: "Admin@Example.com" };

    it("normalises the email and accepts a 12 to 128 character password", () => {
      expect(parseCreateAdminEnv({ ...base, ADMIN_PASSWORD: "x".repeat(12) }).ADMIN_EMAIL).toBe(
        "admin@example.com",
      );
      expect(() => parseCreateAdminEnv({ ...base, ADMIN_PASSWORD: "x".repeat(128) })).not.toThrow();
    });

    it.each([
      ["too short", "short-pw-11"],
      ["too long", `canary-${"x".repeat(129)}`],
      ["missing", undefined],
    ])("refuses a password that's %s without echoing it", (_label, value) => {
      let message = "";
      try {
        parseCreateAdminEnv({ ...base, ADMIN_PASSWORD: value });
      } catch (err) {
        expect(err).toBeInstanceOf(CreateAdminError);
        message = (err as Error).message;
      }
      expect(message).toBe("ADMIN_PASSWORD: must be 12 to 128 characters");
    });

    it("refuses a missing or invalid email without echoing it", () => {
      for (const ADMIN_EMAIL of [undefined, "not-an-email-canary"]) {
        let message = "";
        try {
          parseCreateAdminEnv({ ...base, ADMIN_EMAIL, ADMIN_PASSWORD: "x".repeat(12) });
        } catch (err) {
          message = (err as Error).message;
        }
        expect(message).toMatch(/^ADMIN_EMAIL: /);
        expect(message).not.toContain("canary");
      }
    });

    it("refuses an accented email (the login schema would refuse it too)", () => {
      expect(() =>
        parseCreateAdminEnv({
          ...base,
          ADMIN_EMAIL: "admín@example.com",
          ADMIN_PASSWORD: "x".repeat(12),
        }),
      ).toThrow("ADMIN_EMAIL: must be an email address");
    });
  });
});
