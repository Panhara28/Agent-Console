import type Redis from "ioredis";
import {
  DEFAULT_LOGIN_RATE_LIMIT,
  emailBucketId,
  ipBucketId,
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

describe("LoginRateLimiter password-change bucket", () => {
  it("uses its own key, per user id", () => {
    const limiter = new LoginRateLimiter({} as Redis, DEFAULT_LOGIN_RATE_LIMIT);
    expect(limiter.key("pwchange", "u-1")).toBe("rl:login:pwchange:u-1");
  });

  it("defaults to 5 attempts", () => {
    expect(DEFAULT_LOGIN_RATE_LIMIT.passwordChangeLimit).toBe(5);
  });

  it("fails closed when Redis errors", async () => {
    const chain = {
      incr: () => chain,
      pexpire: () => chain,
      pttl: () => chain,
      exec: () => Promise.reject(new Error("ECONNREFUSED")),
    };
    const limiter = new LoginRateLimiter(
      { multi: () => chain } as unknown as Redis,
      DEFAULT_LOGIN_RATE_LIMIT,
    );
    await expect(limiter.hitPasswordChange("u-1")).rejects.toBeInstanceOf(
      RateLimiterUnavailableError,
    );
  });

  it("doesn't throw when resetting fails", async () => {
    const limiter = new LoginRateLimiter(
      { del: () => Promise.reject(new Error("down")) } as unknown as Redis,
      DEFAULT_LOGIN_RATE_LIMIT,
    );
    await expect(limiter.resetPasswordChange("u-1")).resolves.toBeUndefined();
  });
});

describe("ipBucketId", () => {
  it.each([
    ["203.0.113.7", "203.0.113.7"],
    ["::ffff:203.0.113.7", "203.0.113.7"],
    ["2001:db8:1:2:aaaa:bbbb:cccc:dddd", "2001:0db8:0001:0002::/64"],
    ["2001:db8:1:2::1", "2001:0db8:0001:0002::/64"],
    ["2001:DB8:1:2::ffff", "2001:0db8:0001:0002::/64"],
    ["fe80::1%eth0", "fe80:0000:0000:0000::/64"],
    ["::1", "0000:0000:0000:0000::/64"],
    [undefined, "unknown"],
  ])("%p → %p", (ip, expected) => {
    expect(ipBucketId(ip)).toBe(expected);
  });

  it("puts every address in one /64 in the same bucket, and other /64s apart", () => {
    expect(ipBucketId("2001:db8:0:1::a")).toBe(ipBucketId("2001:db8:0:1:ffff:ffff:ffff:ffff"));
    expect(ipBucketId("2001:db8:0:1::a")).not.toBe(ipBucketId("2001:db8:0:2::a"));
  });

  it("leaves unparseable input as it is rather than merging it with others", () => {
    expect(ipBucketId("1:2:3")).toBe("1:2:3");
  });
});
