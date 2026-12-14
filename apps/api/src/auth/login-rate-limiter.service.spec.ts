import type Redis from "ioredis";
import {
  DEFAULT_LOGIN_RATE_LIMIT,
  emailBucketId,
  LoginRateLimiter,
  RateLimiterUnavailableError,
} from "./login-rate-limiter.service";

describe("emailBucketId", () => {
  it("puts a fullwidth spelling in the same bucket as the plain address", () => {
    expect(emailBucketId("ＡＤＭＩＮ＠ＥＸＡＭＰＬＥ．ＣＯＭ")).toBe(
      emailBucketId("admin@example.com"),
    );
  });

  it.each(["Admin@Example.com", "  admin@example.com ", "ADMIN@EXAMPLE.COM"])(
    "normalises %p like the account lookup",
    (variant) => {
      expect(emailBucketId(variant)).toBe(emailBucketId("admin@example.com"));
    },
  );

  it("is a SHA-256 hex digest that contains no part of the email", () => {
    const id = emailBucketId("admin@example.com");
    expect(id).toMatch(/^[0-9a-f]{64}$/);
    expect(id).not.toContain("admin");
  });

  it("keeps different addresses apart", () => {
    expect(emailBucketId("a@example.com")).not.toBe(emailBucketId("b@example.com"));
  });
});

describe("LoginRateLimiter", () => {
  it("builds keys from the prefix, the scope and the hashed email", () => {
    const limiter = new LoginRateLimiter({} as Redis, DEFAULT_LOGIN_RATE_LIMIT);
    expect(limiter.key("email", emailBucketId("ＡＤＭＩＮ＠ＥＸＡＭＰＬＥ．ＣＯＭ"))).toBe(
      `rl:login:email:${emailBucketId("admin@example.com")}`,
    );
  });

  it("fails closed when Redis errors", async () => {
    const redis = {
      multi: () => ({
        incr() {
          return this;
        },
        pexpire() {
          return this;
        },
        pttl() {
          return this;
        },
        exec: () => Promise.reject(new Error("ECONNREFUSED")),
      }),
    } as unknown as Redis;
    const limiter = new LoginRateLimiter(redis, DEFAULT_LOGIN_RATE_LIMIT);
    await expect(limiter.hitIp("203.0.113.1")).rejects.toBeInstanceOf(RateLimiterUnavailableError);
  });
});
