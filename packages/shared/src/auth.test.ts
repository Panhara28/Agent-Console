import { LoginRequestSchema, MeResponseSchema, normalizeEmail, RoleSchema } from "./auth";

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
      MeResponseSchema.safeParse({ id: "1", email: "a@b.c", role: "viewer", passwordHash: "x" })
        .success,
    ).toBe(false);
  });
});
