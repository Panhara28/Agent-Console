import { AuditActionSchema, AuditLogEntrySchema } from "./audit";

describe("audit contracts", () => {
  it("accepts known actions only", () => {
    expect(AuditActionSchema.parse("auth.login")).toBe("auth.login");
    expect(AuditActionSchema.safeParse("auth.anything").success).toBe(false);
  });

  it("rejects unknown keys in an entry", () => {
    const entry = {
      id: "1",
      createdAt: "2026-12-14T00:00:00.000Z",
      actorType: "user",
      actorId: "u1",
      action: "auth.login",
      targetType: null,
      targetId: null,
      metadata: null,
      ip: "127.0.0.1",
    };
    expect(AuditLogEntrySchema.parse(entry)).toEqual(entry);
    expect(AuditLogEntrySchema.safeParse({ ...entry, userAgent: "x" }).success).toBe(false);
  });
});
