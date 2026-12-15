import type { AuditAction } from "@agent-console/shared";
import type { PrismaService } from "../prisma/prisma.service";
import { AuditService, MAX_METADATA_BYTES, REDACTED, redactMetadata } from "./audit.service";

function setup() {
  const create = jest.fn().mockResolvedValue({});
  const prisma = { auditLog: { create } } as unknown as PrismaService;
  return { service: new AuditService(prisma), create };
}

describe("redactMetadata", () => {
  it("redacts sensitive keys at any depth, case-insensitively", () => {
    expect(
      redactMetadata({
        email: "a@b.c",
        Password: "hunter2",
        nested: { refreshToken: "abc", list: [{ apiKey: "k", ok: 1 }] },
        authorization: "Bearer x",
        Cookie: "s=1",
        passwordHash: "$argon2id$...",
        clientSecret: "s",
      }),
    ).toEqual({
      email: "a@b.c",
      Password: REDACTED,
      nested: { refreshToken: REDACTED, list: [{ apiKey: REDACTED, ok: 1 }] },
      authorization: REDACTED,
      Cookie: REDACTED,
      passwordHash: REDACTED,
      clientSecret: REDACTED,
    });
  });

  it("keeps the changeRequired flag that the password audit rows record", () => {
    expect(redactMetadata({ sessionsRevoked: 1, changeRequired: true })).toEqual({
      sessionsRevoked: 1,
      changeRequired: true,
    });
  });
});

describe("AuditService.record", () => {
  it("writes a row with redacted metadata", async () => {
    const { service, create } = setup();
    await service.record({
      actor: { type: "user", id: "u1" },
      action: "auth.login",
      target: { type: "session", id: "s1" },
      metadata: { token: "secret-value", method: "password" },
      ip: "203.0.113.7",
      userAgent: "jest",
    });
    expect(create).toHaveBeenCalledWith({
      data: {
        actorType: "user",
        actorId: "u1",
        action: "auth.login",
        targetType: "session",
        targetId: "s1",
        metadata: { token: REDACTED, method: "password" },
        ip: "203.0.113.7",
        userAgent: "jest",
      },
    });
    expect(JSON.stringify(create.mock.calls)).not.toContain("secret-value");
  });

  it("never stores an id for anonymous actors", async () => {
    const { service, create } = setup();
    await service.record({
      actor: { type: "anonymous", id: "someone" },
      action: "auth.login_failed",
    });
    expect(create.mock.calls[0][0].data.actorId).toBeNull();
  });

  it("replaces oversized metadata with a marker", async () => {
    const { service, create } = setup();
    await service.record({
      actor: { type: "system" },
      action: "user.created",
      metadata: { note: "x".repeat(MAX_METADATA_BYTES) },
    });
    expect(create.mock.calls[0][0].data.metadata).toEqual({
      truncated: true,
      originalBytes: expect.any(Number),
    });
  });

  it("clips long fields to the column sizes", async () => {
    const { service, create } = setup();
    await service.record({
      actor: { type: "user", id: "u".repeat(100) },
      action: "auth.logout",
      userAgent: "a".repeat(1000),
    });
    const { data } = create.mock.calls[0][0];
    expect(data.actorId).toHaveLength(64);
    expect(data.userAgent).toHaveLength(512);
  });

  it("rejects unknown actions", async () => {
    const { service, create } = setup();
    await expect(
      service.record({ actor: { type: "system" }, action: "made.up" as AuditAction }),
    ).rejects.toThrow();
    expect(create).not.toHaveBeenCalled();
  });

  it("writes through the transaction client when one is given", async () => {
    const { service, create } = setup();
    const txCreate = jest.fn().mockResolvedValue({});
    const tx = { auditLog: { create: txCreate } } as never;
    await service.record({ actor: { type: "system" }, action: "user.created" }, tx);
    expect(txCreate).toHaveBeenCalledTimes(1);
    expect(create).not.toHaveBeenCalled();
  });
});
