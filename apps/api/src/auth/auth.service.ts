import { Injectable } from "@nestjs/common";
import type { LoginRequest, MeResponse } from "@agent-console/shared";
import { AuditService } from "../audit/audit.service";
import type { ClientInfo } from "../common/http";
import { generateToken, hashToken } from "../common/tokens";
import { Prisma } from "../generated/prisma/client";
import { PrismaService } from "../prisma/prisma.service";
import { ACCESS_TTL_MS, REFRESH_TTL_MS, SESSION_TTL_MS } from "./auth.constants";
import type { IssuedTokens } from "./cookies";
import { LoginRateLimiter, type RateLimitResult } from "./login-rate-limiter.service";
import { PasswordService } from "./password.service";

export type RefreshOutcome =
  | { kind: "ok"; tokens: IssuedTokens }
  /** No such token, or its session is revoked, expired or belongs to a disabled user. */
  | { kind: "invalid" }
  /** A token that was already exchanged was presented again: the session has been revoked. */
  | { kind: "reuse" };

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
          ...(upgradedHash ? { metadata: { argon2ParamsUpgraded: true } } : {}),
          ...client,
        },
        tx,
      );
      return issued.tokens;
    });

    await this.limiter.resetEmail(user.email);
    return { kind: "ok", user: { id: user.id, email: user.email, role: user.role }, tokens };
  }

  /**
   * Exchanges a refresh token for a new access and refresh token (rotation).
   *
   * Runs in one transaction. The token is claimed with
   * `updateMany({ where: { id, rotatedAt: null } })`; a count of 0 means another request already
   * exchanged it, which is treated like any other reuse: the whole session is revoked and
   * auth.refresh_reuse_detected is recorded. The transaction returns its outcome instead of
   * throwing, so the revocation and its audit row are committed before the caller answers 401.
   * Rotation also replaces the session's access token, so the previous one stops working.
   */
  async refresh(
    refreshToken: string | undefined,
    client: ClientInfo,
    now = new Date(),
  ): Promise<RefreshOutcome> {
    if (!refreshToken) return { kind: "invalid" };
    const tokenHash = hashToken(refreshToken);
    return this.retryOnWriteConflict(() =>
      this.prisma.$transaction((tx) => this.rotate(tx, tokenHash, client, now)),
    );
  }

  private async rotate(
    tx: Prisma.TransactionClient,
    tokenHash: string,
    client: ClientInfo,
    now: Date,
  ): Promise<RefreshOutcome> {
    const token = await tx.refreshToken.findUnique({
      where: { tokenHash },
      select: {
        id: true,
        expiresAt: true,
        rotatedAt: true,
        session: {
          select: {
            id: true,
            revokedAt: true,
            expiresAt: true,
            user: { select: { id: true, disabledAt: true } },
          },
        },
      },
    });
    if (!token) return { kind: "invalid" };
    const { session } = token;
    if (
      session.revokedAt !== null ||
      session.expiresAt <= now ||
      token.expiresAt <= now ||
      session.user.disabledAt !== null
    ) {
      return { kind: "invalid" };
    }
    if (token.rotatedAt !== null) {
      return this.revokeForReuse(tx, session.id, session.user.id, client, now);
    }
    const claimed = await tx.refreshToken.updateMany({
      where: { id: token.id, rotatedAt: null },
      data: { rotatedAt: now },
    });
    if (claimed.count === 0) {
      return this.revokeForReuse(tx, session.id, session.user.id, client, now);
    }

    const accessToken = generateToken();
    const refreshToken = generateToken();
    const cap = session.expiresAt.getTime();
    const accessExpiresAt = new Date(Math.min(now.getTime() + ACCESS_TTL_MS, cap));
    const refreshExpiresAt = new Date(Math.min(now.getTime() + REFRESH_TTL_MS, cap));
    await tx.session.update({
      where: { id: session.id },
      data: { accessTokenHash: hashToken(accessToken), accessExpiresAt },
      select: { id: true },
    });
    await tx.refreshToken.create({
      data: {
        sessionId: session.id,
        tokenHash: hashToken(refreshToken),
        expiresAt: refreshExpiresAt,
      },
      select: { id: true },
    });
    await this.audit.record(
      {
        actor: { type: "user", id: session.user.id },
        action: "auth.refresh",
        target: { type: "session", id: session.id },
        ...client,
      },
      tx,
    );
    return {
      kind: "ok",
      tokens: {
        accessToken,
        refreshToken,
        accessMaxAgeMs: accessExpiresAt.getTime() - now.getTime(),
        refreshMaxAgeMs: refreshExpiresAt.getTime() - now.getTime(),
      },
    };
  }

  private async revokeForReuse(
    tx: Prisma.TransactionClient,
    sessionId: string,
    userId: string,
    client: ClientInfo,
    now: Date,
  ): Promise<RefreshOutcome> {
    await tx.session.updateMany({
      where: { id: sessionId, revokedAt: null },
      data: { revokedAt: now, revokedReason: "refresh_reuse" },
    });
    await this.audit.record(
      {
        // Whoever presented the token may not be the user, so the actor is anonymous.
        actor: { type: "anonymous" },
        action: "auth.refresh_reuse_detected",
        target: { type: "session", id: sessionId },
        metadata: { userId },
        ...client,
      },
      tx,
    );
    return { kind: "reuse" };
  }

  /**
   * Revokes the caller's session. The session is found by the access cookie, ignoring the access
   * token's expiry (so logout works after it lapses), or else by an unexchanged refresh token.
   * Writes auth.logout only when it actually revoked a live session.
   */
  async logout(
    tokens: { accessToken?: string; refreshToken?: string },
    client: ClientInfo,
    now = new Date(),
  ): Promise<void> {
    const sessionSelect = { id: true, userId: true, revokedAt: true, expiresAt: true } as const;
    let session = tokens.accessToken
      ? await this.prisma.session.findUnique({
          where: { accessTokenHash: hashToken(tokens.accessToken) },
          select: sessionSelect,
        })
      : null;
    if (!session && tokens.refreshToken) {
      const token = await this.prisma.refreshToken.findUnique({
        where: { tokenHash: hashToken(tokens.refreshToken) },
        select: { rotatedAt: true, session: { select: sessionSelect } },
      });
      session = token && token.rotatedAt === null ? token.session : null;
    }
    if (!session || session.revokedAt !== null || session.expiresAt <= now) return;

    const { id, userId } = session;
    await this.prisma.$transaction(async (tx) => {
      const revoked = await tx.session.updateMany({
        where: { id, revokedAt: null },
        data: { revokedAt: now, revokedReason: "logout" },
      });
      if (revoked.count === 0) return;
      await this.audit.record(
        {
          actor: { type: "user", id: userId },
          action: "auth.logout",
          target: { type: "session", id },
          ...client,
        },
        tx,
      );
    });
  }

  /** Retries once on a MySQL deadlock or write conflict (Prisma P2034). On the retry, the losing
   * request sees the token as already exchanged and takes the reuse path. */
  private async retryOnWriteConflict<T>(run: () => Promise<T>): Promise<T> {
    try {
      return await run();
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2034") {
        return run();
      }
      throw err;
    }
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
