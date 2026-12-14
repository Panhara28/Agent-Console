import {
  ChangeRoleRequestSchema,
  CreateUserRequestSchema,
  UserIdParamSchema,
  UserListQuerySchema,
  UserPageSchema,
  UserSummarySchema,
} from "./users";

const id = "0193b6a0-7c1e-7d2a-9f3b-1a2b3c4d5e6f";

describe("UserIdParamSchema", () => {
  it("accepts a uuid and rejects anything else", () => {
    expect(UserIdParamSchema.parse(id)).toBe(id);
    for (const bad of ["", "1", "not-a-uuid", `${id}x`, "' OR 1=1 --"]) {
      expect(UserIdParamSchema.safeParse(bad).success).toBe(false);
    }
  });
});

describe("UserListQuerySchema", () => {
  it("defaults the limit and coerces it from the query string", () => {
    expect(UserListQuerySchema.parse({})).toEqual({ limit: 50 });
    expect(UserListQuerySchema.parse({ limit: "10", role: "admin", status: "disabled" })).toEqual({
      limit: 10,
      role: "admin",
      status: "disabled",
    });
  });

  it.each([
    { limit: "0" },
    { limit: "101" },
    { limit: "1.5" },
    { cursor: "42" },
    { role: "root" },
    { status: "deleted" },
    { email: "a@b.co" },
  ])("rejects %p", (query) => {
    expect(UserListQuerySchema.safeParse(query).success).toBe(false);
  });
});

describe("CreateUserRequestSchema", () => {
  const valid = { email: " New.User@Example.com", role: "operator", password: "p".repeat(12) };

  it("normalises the email", () => {
    expect(CreateUserRequestSchema.parse(valid)).toEqual({
      ...valid,
      email: "new.user@example.com",
    });
  });

  it.each([
    { ...valid, email: "nëw@example.com" },
    { ...valid, email: "not-an-email" },
    { ...valid, role: "superadmin" },
    { ...valid, password: "p".repeat(11) },
    { ...valid, password: "p".repeat(129) },
    { ...valid, disabledAt: null },
    { ...valid, passwordHash: "$argon2id$..." },
    { email: valid.email, password: valid.password },
  ])("rejects %p", (body) => {
    expect(CreateUserRequestSchema.safeParse(body).success).toBe(false);
  });
});

describe("ChangeRoleRequestSchema", () => {
  it("accepts a role and nothing else", () => {
    expect(ChangeRoleRequestSchema.parse({ role: "approver" })).toEqual({ role: "approver" });
    expect(ChangeRoleRequestSchema.safeParse({ role: "approver", id }).success).toBe(false);
    expect(ChangeRoleRequestSchema.safeParse({ role: "owner" }).success).toBe(false);
    expect(ChangeRoleRequestSchema.safeParse({}).success).toBe(false);
  });
});

describe("UserSummarySchema and UserPageSchema", () => {
  const summary = {
    id,
    email: "a@b.co",
    role: "viewer",
    disabledAt: null,
    createdAt: "2026-12-14T00:00:00.000Z",
  };

  it("accepts a summary page", () => {
    expect(UserPageSchema.parse({ items: [summary], nextCursor: null })).toEqual({
      items: [summary],
      nextCursor: null,
    });
  });

  it("rejects a summary carrying a password hash", () => {
    expect(UserSummarySchema.safeParse({ ...summary, passwordHash: "x" }).success).toBe(false);
  });
});
