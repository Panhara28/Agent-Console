import { randomUUID } from "node:crypto";
import { AuditService } from "../src/audit/audit.service";
import { PrismaService } from "../src/prisma/prisma.service";

describe("AuditService (e2e)", () => {
  const prisma = new PrismaService(process.env.DATABASE_URL as string);
  const audit = new AuditService(prisma);

  afterAll(async () => {
    await prisma.$disconnect();
  });

  it("writes a redacted row", async () => {
    const targetId = randomUUID();
    await audit.record({
      actor: { type: "system", id: "e2e" },
      action: "user.created",
      target: { type: "user", id: targetId },
      metadata: { email: "a@example.test", password: "never-stored" },
    });
    const row = await prisma.auditLog.findFirst({ where: { targetId } });
    expect(row).toMatchObject({ actorType: "system", actorId: "e2e", action: "user.created" });
    expect(row?.metadata).toEqual({ email: "a@example.test", password: "[REDACTED]" });
  });

  it("commits the audit row with the change it records", async () => {
    const email = `${randomUUID()}@example.test`;
    const user = await prisma.$transaction(async (tx) => {
      const created = await tx.user.create({ data: { email, passwordHash: "x" } });
      await audit.record(
        {
          actor: { type: "system" },
          action: "user.created",
          target: { type: "user", id: created.id },
        },
        tx,
      );
      return created;
    });
    expect(await prisma.auditLog.count({ where: { targetId: user.id } })).toBe(1);
    await prisma.user.delete({ where: { id: user.id } });
  });

  it("rolls the audit row back when the change fails", async () => {
    const email = `${randomUUID()}@example.test`;
    let userId = "";
    await expect(
      prisma.$transaction(async (tx) => {
        const created = await tx.user.create({ data: { email, passwordHash: "x" } });
        userId = created.id;
        await audit.record(
          {
            actor: { type: "system" },
            action: "user.created",
            target: { type: "user", id: created.id },
          },
          tx,
        );
        throw new Error("simulated failure after the audit write");
      }),
    ).rejects.toThrow("simulated failure");
    expect(userId).not.toBe("");
    expect(await prisma.auditLog.count({ where: { targetId: userId } })).toBe(0);
    expect(await prisma.user.findUnique({ where: { email } })).toBeNull();
  });
});
