import type { AuditService } from "../audit/audit.service";
import type { PrismaService } from "../prisma/prisma.service";
import { AuthService } from "./auth.service";
import type { LoginRateLimiter } from "./login-rate-limiter.service";
import type { PasswordService } from "./password.service";

const allowed = { allowed: true, retryAfterSeconds: 900, firstOverLimit: false };

function setup(user: Record<string, unknown> | null, passwordOk: boolean) {
  const verify = jest.fn().mockResolvedValue(passwordOk);
  const record = jest.fn().mockResolvedValue(undefined);
  const hitEmail = jest.fn().mockResolvedValue(allowed);
  const service = new AuthService(
    { user: { findUnique: jest.fn().mockResolvedValue(user) } } as unknown as PrismaService,
    { record } as unknown as AuditService,
    {
      verify,
      dummyHash: jest.fn().mockResolvedValue("$argon2id$dummy"),
      needsRehash: () => false,
    } as unknown as PasswordService,
    {
      hitIp: jest.fn().mockResolvedValue(allowed),
      hitEmail,
      resetEmail: jest.fn(),
    } as unknown as LoginRateLimiter,
  );
  return { service, verify, record, hitEmail };
}

const input = { email: "admin@example.com", password: "wrong" };
const known = {
  id: "u1",
  email: "admin@example.com",
  role: "admin",
  passwordHash: "$argon2id$real",
  disabledAt: null,
};

describe("AuthService.login failures", () => {
  it("still runs argon2 verify, against the dummy hash, for an unknown email", async () => {
    const { service, verify, record } = setup(null, false);
    await expect(service.login(input, {})).resolves.toEqual({ kind: "invalid" });
    expect(verify).toHaveBeenCalledWith("$argon2id$dummy", "wrong");
    const entry = record.mock.calls[0]?.[0];
    expect(entry).toMatchObject({
      action: "auth.login_failed",
      metadata: { reason: "unknown_account" },
    });
    expect(entry.target).toBeUndefined();
    expect(JSON.stringify(entry)).not.toContain("admin@example.com");
  });

  it("gives a wrong password and a disabled account the same outcome", async () => {
    const wrong = setup(known, false);
    const disabled = setup({ ...known, disabledAt: new Date() }, true);
    const a = await wrong.service.login(input, {});
    const b = await disabled.service.login(input, {});
    expect(a).toEqual({ kind: "invalid" });
    expect(b).toEqual(a);
    expect(wrong.verify).toHaveBeenCalledWith("$argon2id$real", "wrong");
    expect(disabled.verify).toHaveBeenCalledTimes(1);
  });

  it("keys the email bucket on the stored email when the account exists", async () => {
    const { service, hitEmail } = setup(known, false);
    await service.login({ ...input, email: "admín@example.com" }, {});
    expect(hitEmail).toHaveBeenCalledWith("admin@example.com");
  });
});

describe("AuthService.changePassword", () => {
  const body = { currentPassword: "old-password-123", newPassword: "new-password-456" };

  function build(hit: { allowed: boolean; firstOverLimit: boolean }, passwordOk = true) {
    const verify = jest.fn().mockResolvedValue(passwordOk);
    const hash = jest.fn().mockResolvedValue("$argon2id$new");
    const record = jest.fn().mockResolvedValue(undefined);
    const findUnique = jest
      .fn()
      .mockResolvedValue({ id: "u1", passwordHash: "$argon2id$old", disabledAt: null });
    const transaction = jest.fn();
    const service = new AuthService(
      { user: { findUnique }, $transaction: transaction } as unknown as PrismaService,
      { record } as unknown as AuditService,
      { verify, hash } as unknown as PasswordService,
      {
        hitPasswordChange: jest.fn().mockResolvedValue({ ...hit, retryAfterSeconds: 42 }),
        resetPasswordChange: jest.fn(),
      } as unknown as LoginRateLimiter,
    );
    return { service, verify, hash, record, findUnique, transaction };
  }

  it("does no database or argon2 work when over the limit, and audits only the first time", async () => {
    const first = build({ allowed: false, firstOverLimit: true });
    await expect(first.service.changePassword("u1", body, {})).resolves.toEqual({
      kind: "rate_limited",
      retryAfterSeconds: 42,
    });
    expect(first.findUnique).not.toHaveBeenCalled();
    expect(first.verify).not.toHaveBeenCalled();
    expect(first.hash).not.toHaveBeenCalled();
    expect(first.record).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "user.password_change_failed",
        metadata: { reason: "rate_limited" },
      }),
    );

    const later = build({ allowed: false, firstOverLimit: false });
    await later.service.changePassword("u1", body, {});
    expect(later.record).not.toHaveBeenCalled();
  });

  it("refuses a wrong current password without hashing or opening a transaction", async () => {
    const { service, hash, record, transaction } = build(
      { allowed: true, firstOverLimit: false },
      false,
    );
    await expect(service.changePassword("u1", body, {})).resolves.toEqual({ kind: "bad_password" });
    expect(hash).not.toHaveBeenCalled();
    expect(transaction).not.toHaveBeenCalled();
    const entry = record.mock.calls[0]?.[0];
    expect(entry).toMatchObject({ metadata: { reason: "bad_password" } });
    expect(JSON.stringify(entry)).not.toContain(body.currentPassword);
    expect(JSON.stringify(entry)).not.toContain(body.newPassword);
  });
});
