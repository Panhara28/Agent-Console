import { Injectable } from "@nestjs/common";
import type { LoginRequest, MeResponse } from "@agent-console/shared";
import { AuditService } from "../audit/audit.service";
import type { ClientInfo } from "../common/http";
import { generateToken, hashToken } from "../common/tokens";
import type { Prisma } from "../generated/prisma/client";
import { PrismaService } from "../prisma/prisma.service";
import { ACCESS_TTL_MS, REFRESH_TTL_MS, SESSION_TTL_MS } from "./auth.constants";
import type { IssuedTokens } from "./cookies";
import { LoginRateLimiter, type RateLimitResult } from "./login-rate-limiter.service";
import { PasswordService } from "./password.service";

export type LoginOutcome =
  | { kind: "ok"; user: MeResponse; tokens: IssuedTokens }
  | { kind: "invalid" }
  | { kind: "rate_limited"; retryAfterSeconds: number };

@Injectable()
export class AuthService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly passwords: PasswordService,
    private readonly limiter: LoginRateLimiter,
  ) {}

  /**
   * Email and password login.
   *
   * Order matters: the per-IP limit runs before any database or argon2 work; the per-email limit
   * runs after the account lookup, keyed on the stored email when the account exists, so every
   * spelling the database matches to that account shares one bucket. argon2 verify always runs
   * (against a dummy hash for unknown emails), so response time doesn't reveal whether an account
   * exists. Unknown email, wrong password and disabled account give the same outcome.
   *
   * Throws RateLimiterUnavailableError when Redis is down (the controller answers 503).
   */
  async login(input: LoginRequest, client: ClientInfo, now = new Date()): Promise<LoginOutcome> {
    const ipHit = await this.limiter.hitIp(client.ip);
    if (!ipHit.allowed) return this.rateLimited(ipHit, "ip", client);

    const user = await this.prisma.user.findUnique({
      where: { email: input.email },
      select: { id: true, email: true, role: true, passwordHash: true, disabledAt: true },
    });

    const emailHit = await this.limiter.hitEmail(user?.email ?? input.email);
    if (!emailHit.allowed) return this.rateLimited(emailHit, "email", client, user?.id);

    const storedHash = user?.passwordHash ?? (await this.passwords.dummyHash());
    const passwordOk = await this.passwords.verify(storedHash, input.password);

    if (!user || !passwordOk || user.disabledAt !== null) {
      const reason = !user ? "unknown_account" : !passwordOk ? "bad_password" : "disabled";
      await this.audit.record({
        actor: { type: "anonymous" },
        action: "auth.login_failed",
        // Nothing about an unknown email is stored, not even a hash.
        ...(user ? { target: { type: "user", id: user.id } } : {}),
        metadata: { reason },
        ...client,
      });
      return { kind: "invalid" };
    }

    // Hash outside the transaction: argon2 takes tens of milliseconds.
    const upgradedHash = this.passwords.needsRehash(user.passwordHash)
      ? await this.passwords.hash(input.password)
      : null;

    const tokens = await this.prisma.$transaction(async (tx) => {
      if (upgradedHash) {
        await tx.user.update({ where: { id: user.id }, data: { passwordHash: upgradedHash } });
      }
      const issued = await this.createSession(tx, user.id, client, now);
      await this.audit.record(
        {
          actor: { type: "user", id: user.id },
          action: "auth.login",
          target: { type: "session", id: issued.sessionId },
          ...(upgradedHash ? { metadata: { passwordRehashed: true } } : {}),
          ...client,
        },
        tx,
      );
      return issued.tokens;
    });

    await this.limiter.resetEmail(user.email);
    return { kind: "ok", user: { id: user.id, email: user.email, role: user.role }, tokens };
  }

  private async rateLimited(
    hit: RateLimitResult,
    scope: "ip" | "email",
    client: ClientInfo,
    userId?: string,
  ): Promise<LoginOutcome> {
    // Audited once per bucket per window, so a flood of attempts can't flood the audit log.
    if (hit.firstOverLimit) {
      await this.audit.record({
        actor: { type: "anonymous" },
        action: "auth.login_rate_limited",
        ...(userId ? { target: { type: "user", id: userId } } : {}),
        metadata: { scope },
        ...client,
      });
    }
    return { kind: "rate_limited", retryAfterSeconds: hit.retryAfterSeconds };
  }

  /** New session with its first access and refresh tokens. Only the tokens' hashes are stored. */
  private async createSession(
    tx: Prisma.TransactionClient,
    userId: string,
    client: ClientInfo,
    now: Date,
  ): Promise<{ sessionId: string; tokens: IssuedTokens }> {
    const accessToken = generateToken();
    const refreshToken = generateToken();
    const expiresAt = new Date(now.getTime() + SESSION_TTL_MS);
    const accessExpiresAt = new Date(Math.min(now.getTime() + ACCESS_TTL_MS, expiresAt.getTime()));
    const refreshExpiresAt = new Date(
      Math.min(now.getTime() + REFRESH_TTL_MS, expiresAt.getTime()),
    );
    const session = await tx.session.create({
      data: {
        userId,
        accessTokenHash: hashToken(accessToken),
        accessExpiresAt,
        expiresAt,
        ip: client.ip?.slice(0, 45),
        userAgent: client.userAgent?.slice(0, 512),
        refreshTokens: {
          create: { tokenHash: hashToken(refreshToken), expiresAt: refreshExpiresAt },
        },
      },
      select: { id: true },
    });
    return {
      sessionId: session.id,
      tokens: {
        accessToken,
        refreshToken,
        accessMaxAgeMs: accessExpiresAt.getTime() - now.getTime(),
        refreshMaxAgeMs: refreshExpiresAt.getTime() - now.getTime(),
      },
    };
  }
}
