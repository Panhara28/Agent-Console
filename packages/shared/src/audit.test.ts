import {
  AuditActionSchema,
  AuditLogEntrySchema,
  AuditLogPageSchema,
  AuditLogQuerySchema,
} from "./audit";

describe("audit contracts", () => {
  it("accepts known actions only", () => {
    expect(AuditActionSchema.parse("auth.login")).toBe("auth.login");
    expect(AuditActionSchema.safeParse("auth.anything").success).toBe(false);
    for (const action of [
      "user.created",
      "user.role_changed",
      "user.disabled",
      "user.enabled",
      "user.password_changed",
      "user.password_change_failed",
    ]) {
      expect(AuditActionSchema.parse(action)).toBe(action);
    }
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

describe("AuditLogQuerySchema", () => {
  it("defaults the limit to 50 and coerces query strings", () => {
    expect(AuditLogQuerySchema.parse({})).toEqual({ limit: 50 });
    expect(AuditLogQuerySchema.parse({ cursor: "42", limit: "10" })).toEqual({
      cursor: "42",
      limit: 10,
    });
  });

  it.each([
    { cursor: "abc" },
    { cursor: "0" },
    { cursor: "-1" },
    { cursor: "1".repeat(19) },
    { limit: "0" },
    { limit: "101" },
    { limit: "1.5" },
    { other: "x" },
  ])("rejects %p", (query) => {
    expect(AuditLogQuerySchema.safeParse(query).success).toBe(false);
  });
});

describe("AuditLogPageSchema", () => {
  it("is strict", () => {
    expect(AuditLogPageSchema.parse({ items: [], nextCursor: null })).toEqual({
      items: [],
      nextCursor: null,
    });
    expect(AuditLogPageSchema.safeParse({ items: [], nextCursor: null, total: 1 }).success).toBe(
      false,
    );
  });
});
