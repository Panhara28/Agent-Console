import type Redis from "ioredis";
import {
  emailBucketId,
  type LoginRateLimitOptions,
  LoginRateLimiter,
} from "../src/auth/login-rate-limiter.service";
import { clearRedisPrefix, testRedis, uniqueRateLimitPrefix } from "./helpers";

describe("LoginRateLimiter on real Redis (e2e)", () => {
  let redis: Redis;
  let options: LoginRateLimitOptions;
  let limiter: LoginRateLimiter;

  beforeAll(() => {
    redis = testRedis();
  });

  beforeEach(() => {
    options = {
      prefix: uniqueRateLimitPrefix(),
      ipLimit: 20,
      emailLimit: 5,
      passwordChangeLimit: 5,
      windowMs: 60_000,
    };
    limiter = new LoginRateLimiter(redis, options);
  });

  afterEach(async () => {
    await clearRedisPrefix(redis, options.prefix);
  });

  afterAll(async () => {
    await redis.quit();
  });

  it("allows 20 attempts per IP and refuses the 21st", async () => {
    for (let i = 1; i <= 20; i++) {
      expect((await limiter.hitIp("203.0.113.7")).allowed).toBe(true);
    }
    const over = await limiter.hitIp("203.0.113.7");
    expect(over).toMatchObject({ allowed: false, firstOverLimit: true });
    expect(over.retryAfterSeconds).toBeGreaterThan(0);
    expect(over.retryAfterSeconds).toBeLessThanOrEqual(60);
    expect((await limiter.hitIp("203.0.113.8")).allowed).toBe(true);
  });

  it("allows 5 attempts per email; the fullwidth spelling counts against the same bucket", async () => {
    for (let i = 1; i <= 3; i++) {
      expect((await limiter.hitEmail("admin@example.com")).allowed).toBe(true);
    }
    for (let i = 4; i <= 5; i++) {
      expect((await limiter.hitEmail("ＡＤＭＩＮ＠ＥＸＡＭＰＬＥ．ＣＯＭ")).allowed).toBe(true);
    }
    expect((await limiter.hitEmail("ＡＤＭＩＮ＠ＥＸＡＭＰＬＥ．ＣＯＭ")).allowed).toBe(false);
    expect((await limiter.hitEmail("admin@example.com")).allowed).toBe(false);
  });

  it("stores no email address in Redis keys", async () => {
    await limiter.hitEmail("admin@example.com");
    const keys = await redis.keys(`${options.prefix}*`);
    expect(keys).toEqual([`${options.prefix}email:${emailBucketId("admin@example.com")}`]);
    expect(keys.join()).not.toContain("example");
  });

  it("reports going over the limit exactly once per window", async () => {
    const results = [];
    for (let i = 0; i < 9; i++) results.push(await limiter.hitEmail("a@example.com"));
    expect(results.filter((r) => r.firstOverLimit)).toHaveLength(1);
    expect(results.map((r) => r.allowed)).toEqual([
      ...Array(5).fill(true),
      ...Array(4).fill(false),
    ]);
  });

  it("uses a fixed window: more attempts don't extend it", async () => {
    await limiter.hitEmail("a@example.com");
    const key = limiter.key("email", emailBucketId("a@example.com"));
    await redis.pexpire(key, 5_000);
    for (let i = 0; i < 10; i++) await limiter.hitEmail("a@example.com");
    expect(await redis.pttl(key)).toBeLessThanOrEqual(5_000);
  });

  it("counts parallel attempts exactly", async () => {
    const results = await Promise.all(
      Array.from({ length: 12 }, () => limiter.hitEmail("race@example.com")),
    );
    expect(results.filter((r) => r.allowed)).toHaveLength(5);
  });

  it("resets an email bucket", async () => {
    for (let i = 0; i < 6; i++) await limiter.hitEmail("a@example.com");
    await limiter.resetEmail("A@example.com");
    expect((await limiter.hitEmail("a@example.com")).allowed).toBe(true);
  });

  describe("password-change bucket", () => {
    it("allows 5 attempts per user and refuses the 6th, once-over reported once", async () => {
      for (let i = 1; i <= 5; i++) {
        expect((await limiter.hitPasswordChange("user-1")).allowed).toBe(true);
      }
      const sixth = await limiter.hitPasswordChange("user-1");
      expect(sixth).toMatchObject({ allowed: false, firstOverLimit: true });
      expect(sixth.retryAfterSeconds).toBeGreaterThan(0);
      expect(sixth.retryAfterSeconds).toBeLessThanOrEqual(60);
      expect(await limiter.hitPasswordChange("user-1")).toMatchObject({
        allowed: false,
        firstOverLimit: false,
      });
    });

    it("keeps users apart and doesn't share counters with the login buckets", async () => {
      for (let i = 1; i <= 6; i++) await limiter.hitPasswordChange("user-1");
      expect((await limiter.hitPasswordChange("user-2")).allowed).toBe(true);
      expect((await limiter.hitEmail("user-1")).allowed).toBe(true);
      expect((await limiter.hitIp("user-1")).allowed).toBe(true);
    });

    it("counts parallel attempts exactly", async () => {
      const results = await Promise.all(
        Array.from({ length: 12 }, () => limiter.hitPasswordChange("user-3")),
      );
      expect(results.filter((r) => r.allowed)).toHaveLength(5);
      expect(results.filter((r) => r.firstOverLimit)).toHaveLength(1);
    });

    it("starts again after a reset", async () => {
      for (let i = 1; i <= 6; i++) await limiter.hitPasswordChange("user-4");
      expect((await limiter.hitPasswordChange("user-4")).allowed).toBe(false);
      await limiter.resetPasswordChange("user-4");
      expect((await limiter.hitPasswordChange("user-4")).allowed).toBe(true);
    });
  });
});
