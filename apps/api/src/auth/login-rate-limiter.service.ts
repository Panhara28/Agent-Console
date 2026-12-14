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
  /** Password-change attempts per window for one signed-in user. */
  passwordChangeLimit: number;
  windowMs: number;
}

export const LOGIN_RATE_LIMIT_OPTIONS = Symbol("LOGIN_RATE_LIMIT_OPTIONS");

export const DEFAULT_LOGIN_RATE_LIMIT: LoginRateLimitOptions = {
  prefix: "rl:login:",
  ipLimit: 20,
  emailLimit: 5,
  passwordChangeLimit: 5,
  windowMs: 15 * 60_000,
};

export type RateLimitScope = "ip" | "email" | "pwchange";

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

/** Expands an IPv6 address to 8 four-digit groups, or returns null if it isn't one. */
function ipv6Groups(address: string): string[] | null {
  const parts = address.split("::");
  if (parts.length > 2) return null;
  const toGroups = (part: string | undefined): string[] | null => {
    if (!part) return [];
    const groups: string[] = [];
    for (const piece of part.split(":")) {
      if (piece.includes(".")) {
        const octets = piece.split(".").map(Number);
        if (octets.length !== 4 || octets.some((o) => !Number.isInteger(o) || o < 0 || o > 255)) {
          return null;
        }
        const [a = 0, b = 0, c = 0, d = 0] = octets;
        groups.push(((a << 8) | b).toString(16), ((c << 8) | d).toString(16));
      } else if (/^[0-9a-f]{1,4}$/i.test(piece)) {
        groups.push(piece);
      } else {
        return null;
      }
    }
    return groups;
  };
  const head = toGroups(parts[0]);
  const tail = parts.length === 2 ? toGroups(parts[1]) : [];
  if (!head || !tail) return null;
  const missing = 8 - head.length - tail.length;
  if (parts.length === 2 ? missing < 1 : missing !== 0) return null;
  return [...head, ...Array<string>(missing).fill("0"), ...tail].map((g) =>
    g.toLowerCase().padStart(4, "0"),
  );
}

/**
 * The per-IP bucket id. IPv4-mapped IPv6 addresses count as their IPv4 address, and other IPv6
 * addresses are grouped by /64: one customer usually controls a whole /64, so per-address
 * buckets would give them 2^64 fresh buckets.
 */
export function ipBucketId(ip: string | undefined): string {
  if (!ip) return "unknown";
  const address = ip.split("%")[0]?.toLowerCase() ?? "";
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(address);
  if (mapped?.[1]) return mapped[1];
  if (!address.includes(":")) return address;
  const groups = ipv6Groups(address);
  return groups ? `${groups.slice(0, 4).join(":")}::/64` : address;
}

/**
 * The email bucket id: SHA-256 of the email after the shared normalizeEmail, so Redis keys don't
 * contain the address in clear and every spelling that normalises to the same address (case,
 * surrounding spaces, fullwidth and other compatibility forms) shares one bucket. Login passes the
 * stored email when the account exists, so variants the database collation also treats as equal
 * (accents) share the account's bucket too. The hash is unsalted, so it hides addresses from a
 * casual look at Redis but isn't secret: anyone who can read Redis can test guessed addresses.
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
    return this.hit(this.key("ip", ipBucketId(ip)), this.options.ipLimit);
  }

  hitEmail(email: string): Promise<RateLimitResult> {
    return this.hit(this.key("email", emailBucketId(email)), this.options.emailLimit);
  }

  /**
   * Counts one attempt to change a user's own password (right or wrong). The id is the user's
   * uuid, which isn't secret, so it is used as is.
   */
  hitPasswordChange(userId: string): Promise<RateLimitResult> {
    return this.hit(this.key("pwchange", userId), this.options.passwordChangeLimit);
  }

  /** After a successful password change the user's counter starts again. */
  async resetPasswordChange(userId: string): Promise<void> {
    try {
      await this.redis.del(this.key("pwchange", userId));
    } catch {
      // The counter expires on its own; the change itself succeeded.
    }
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
