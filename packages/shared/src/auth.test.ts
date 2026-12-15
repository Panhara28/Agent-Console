import { z } from "zod";
import {
  ChangePasswordRequestSchema,
  EmailSchema,
  EmptyBodySchema,
  LoginRequestSchema,
  MeResponseSchema,
  NewPasswordSchema,
  PASSWORD_CHANGE_REQUIRED,
  PasswordChangeRequiredErrorSchema,
  normalizeEmail,
  RoleSchema,
} from "./auth";

describe("normalizeEmail", () => {
  it.each([
    ["Admin@Example.com", "admin@example.com"],
    ["  admin@example.com\t", "admin@example.com"],
    // Fullwidth compatibility forms fold to ASCII (NFKC).
    ["ＡＤＭＩＮ＠ＥＸＡＭＰＬＥ．ＣＯＭ", "admin@example.com"],
    ["ａｄｍｉｎ@example.com", "admin@example.com"],
  ])("normalises %p", (input, expected) => {
    expect(normalizeEmail(input)).toBe(expected);
  });

  it("is idempotent", () => {
    const once = normalizeEmail("ＡＤＭＩＮ＠Example.com");
    expect(normalizeEmail(once)).toBe(once);
  });
});

describe("LoginRequestSchema", () => {
  it("normalises the email", () => {
    expect(LoginRequestSchema.parse({ email: " ＡＤＭＩＮ＠example.COM", password: "x" })).toEqual({
      email: "admin@example.com",
      password: "x",
    });
  });

  it.each([
    { email: "admin@example.com" },
    { email: "not-an-email", password: "x" },
    { email: "admin@example.com", password: "" },
    { email: "admin@example.com", password: "x".repeat(129) },
    { email: "admin@example.com", password: "x", role: "admin" },
  ])("rejects %p", (body) => {
    expect(LoginRequestSchema.safeParse(body).success).toBe(false);
  });
});

describe("RoleSchema and MeResponseSchema", () => {
  it("accepts the four roles only", () => {
    expect(RoleSchema.options).toEqual(["viewer", "operator", "approver", "admin"]);
    expect(RoleSchema.safeParse("root").success).toBe(false);
  });

  it("rejects unknown keys in the me response", () => {
    expect(
      MeResponseSchema.safeParse({
        id: "1",
        email: "a@b.c",
        role: "viewer",
        mustChangePassword: false,
        passwordHash: "x",
      }).success,
    ).toBe(false);
  });

  it("requires a boolean mustChangePassword in the me response", () => {
    const base = { id: "1", email: "a@b.c", role: "viewer" };
    expect(MeResponseSchema.safeParse(base).success).toBe(false);
    expect(MeResponseSchema.safeParse({ ...base, mustChangePassword: "yes" }).success).toBe(false);
    expect(MeResponseSchema.safeParse({ ...base, mustChangePassword: true }).success).toBe(true);
  });
});

describe("PasswordChangeRequiredErrorSchema", () => {
  const body = {
    statusCode: 403,
    error: "Forbidden",
    message: "Password change required",
    code: PASSWORD_CHANGE_REQUIRED,
  };

  it("accepts exactly the 403 body", () => {
    expect(PasswordChangeRequiredErrorSchema.safeParse(body).success).toBe(true);
  });

  it.each([
    { ...body, statusCode: 401 },
    { ...body, error: "Unauthorized" },
    { ...body, code: "other" },
    { ...body, extra: 1 },
    { statusCode: 403, error: "Forbidden", message: "x" },
  ])("rejects %p", (bad) => {
    expect(PasswordChangeRequiredErrorSchema.safeParse(bad).success).toBe(false);
  });
});

describe("NewPasswordSchema", () => {
  it.each([
    [11, false],
    [12, true],
    [128, true],
    [129, false],
  ])("length %i is accepted: %p", (length, ok) => {
    expect(NewPasswordSchema.safeParse("x".repeat(length)).success).toBe(ok);
  });
});

describe("EmptyBodySchema", () => {
  it("accepts {} and rejects any field", () => {
    expect(EmptyBodySchema.parse({})).toEqual({});
    expect(EmptyBodySchema.safeParse({ token: "x" }).success).toBe(false);
  });
});

describe("EmailSchema", () => {
  it.each([
    ["Admin@Example.com", "admin@example.com"],
    ["  ＡＤＭＩＮ＠ＥＸＡＭＰＬＥ．ＣＯＭ ", "admin@example.com"],
    ["first.last+tag@sub.example.org", "first.last+tag@sub.example.org"],
    ["o'neil_x-y@example.co", "o'neil_x-y@example.co"],
  ])("accepts %p as %p", (input, expected) => {
    expect(EmailSchema.parse(input)).toBe(expected);
  });

  it.each([
    "admín@example.com", // accented: utf8mb4_unicode_ci would equate it with admin@
    "admin@exámple.com",
    "ａｄｍｉｎ@exámple.com",
    "ad min@example.com",
    "admin@example",
    ".admin@example.com",
    "admin..x@example.com",
    "not-an-email",
    `${"a".repeat(250)}@example.com`, // over 254 after normalising
    "a".repeat(321),
  ])("rejects %p", (input) => {
    expect(EmailSchema.safeParse(input).success).toBe(false);
  });

  it("accepts exactly what zod's default email check accepts on these samples", () => {
    // Login behaviour must not change by switching to the explicit regex.
    const samples = [
      "a@b.co",
      "a.b@c.de",
      "a+b@c.de",
      "a'b@c.de",
      "a_b@c-d.ef",
      "-a@b.cd",
      "a.@b.cd",
      "a@-b.cd",
      "a@b.c",
      "a@b.c1",
      "a@b..cd",
      "ä@b.cd",
    ];
    for (const sample of samples) {
      expect([sample, EmailSchema.safeParse(sample).success]).toEqual([
        sample,
        z.email().safeParse(sample).success,
      ]);
    }
  });

  it("never echoes the input in error messages", () => {
    const result = EmailSchema.safeParse("sécret-canary@example.com");
    expect(result.success).toBe(false);
    expect(JSON.stringify(result.error?.issues)).not.toContain("canary");
  });
});

describe("LoginRequestSchema email", () => {
  it("refuses an accented spelling", () => {
    expect(
      LoginRequestSchema.safeParse({ email: "admín@example.com", password: "x" }).success,
    ).toBe(false);
  });
});

describe("ChangePasswordRequestSchema", () => {
  const valid = { currentPassword: "old", newPassword: "n".repeat(12) };

  it("accepts a current password of any length and a policy-compliant new one", () => {
    expect(ChangePasswordRequestSchema.parse(valid)).toEqual(valid);
  });

  it.each([
    { ...valid, currentPassword: "" },
    { ...valid, currentPassword: "x".repeat(129) },
    { ...valid, newPassword: "n".repeat(11) },
    { ...valid, newPassword: "n".repeat(129) },
    { currentPassword: "same-password-12", newPassword: "same-password-12" },
    { ...valid, userId: "someone-else" },
    { newPassword: valid.newPassword },
  ])("rejects %p", (body) => {
    expect(ChangePasswordRequestSchema.safeParse(body).success).toBe(false);
  });

  it("never echoes either password in error messages", () => {
    const result = ChangePasswordRequestSchema.safeParse({
      currentPassword: "canary-current-123",
      newPassword: "canary-current-123",
    });
    expect(result.success).toBe(false);
    expect(JSON.stringify(result.error?.issues)).not.toContain("canary");
  });
});
