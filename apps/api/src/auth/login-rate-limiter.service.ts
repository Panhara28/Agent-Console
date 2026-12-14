import { Inject, Injectable } from "@nestjs/common";
import { normalizeEmail } from "@agent-console/shared";
import type Redis from "ioredis";
import { createHash } from "node:crypto";
import { REDIS_CLIENT } from "../redis/redis.constants";

export interface LoginRateLimitOptions {
  /** Redis key prefix. Tests use a unique prefix per run. */
  prefix: string;
  /** Attempts per window from one client IP. */
  ipLimit: number;
  /** Attempts per window against one account (or one unknown email). */
  emailLimit: number;
  windowMs: number;
}

export const LOGIN_RATE_LIMIT_OPTIONS = Symbol("LOGIN_RATE_LIMIT_OPTIONS");

export const DEFAULT_LOGIN_RATE_LIMIT: LoginRateLimitOptions = {
  prefix: "rl:login:",
  ipLimit: 20,
  emailLimit: 5,
  windowMs: 15 * 60_000,
};

export type RateLimitScope = "ip" | "email";

export interface RateLimitResult {
  allowed: boolean;
  /** Seconds until the window resets (for Retry-After). */
  retryAfterSeconds: number;
  /** True for exactly one attempt per window: the first one over the limit. Used to audit once. */
  firstOverLimit: boolean;
}

/** Thrown when Redis can't be reached. Login fails closed (503) instead of skipping the limit. */
export class RateLimiterUnavailableError extends Error {
  constructor() {
    super("Rate limiter unavailable");
    this.name = "RateLimiterUnavailableError";
  }
}

/**
 * The email bucket id: SHA-256 of the email after the shared normalizeEmail, so Redis keys never
 * contain an email address and every spelling that normalises to the same address (case,
 * surrounding spaces, fullwidth and other compatibility forms) shares one bucket. Login passes the
 * stored email when the account exists, so variants the database collation also treats as equal
 * (accents) share the account's bucket too.
 */
export function emailBucketId(email: string): string {
  return createHash("sha256").update(normalizeEmail(email), "utf8").digest("hex");
}

/**
 * Fixed-window login attempt counters in Redis. Every attempt counts (not only failures), and
 * the counter is incremented before the password is checked, so parallel requests can't get past
 * the limit. PEXPIRE ... NX sets the window once: further attempts can't extend a lockout.
 */
@Injectable()
export class LoginRateLimiter {
  constructor(
    @Inject(REDIS_CLIENT) private readonly redis: Redis,
    @Inject(LOGIN_RATE_LIMIT_OPTIONS) private readonly options: LoginRateLimitOptions,
  ) {}

  key(scope: RateLimitScope, id: string): string {
    return `${this.options.prefix}${scope}:${id}`;
  }

  hitIp(ip: string | undefined): Promise<RateLimitResult> {
    return this.hit(this.key("ip", ip ?? "unknown"), this.options.ipLimit);
  }

  hitEmail(email: string): Promise<RateLimitResult> {
    return this.hit(this.key("email", emailBucketId(email)), this.options.emailLimit);
  }

  /** After a successful login the account's counter starts again. The IP counter doesn't. */
  async resetEmail(email: string): Promise<void> {
    try {
      await this.redis.del(this.key("email", emailBucketId(email)));
    } catch {
      // Not resetting only means the counter expires on its own; the login itself succeeded.
    }
  }

  private async hit(key: string, limit: number): Promise<RateLimitResult> {
    let results: [Error | null, unknown][] | null;
    try {
      results = await this.redis
        .multi()
        .incr(key)
        .pexpire(key, this.options.windowMs, "NX")
        .pttl(key)
        .exec();
    } catch {
      throw new RateLimiterUnavailableError();
    }
    const [incr, , ttl] = results ?? [];
    if (!incr || !ttl || results?.some(([err]) => err !== null)) {
      throw new RateLimiterUnavailableError();
    }
    const count = Number(incr[1]);
    const pttl = Number(ttl[1]);
    const remainingMs = pttl > 0 ? pttl : this.options.windowMs;
    return {
      allowed: count <= limit,
      retryAfterSeconds: Math.max(1, Math.ceil(remainingMs / 1000)),
      firstOverLimit: count === limit + 1,
    };
  }
}
