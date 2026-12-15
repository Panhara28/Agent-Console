import { Injectable } from "@nestjs/common";
import type { ChangePasswordRequest, LoginRequest, MeResponse } from "@agent-console/shared";
import { AuditService } from "../audit/audit.service";
import type { ClientInfo } from "../common/http";
import { retryOnWriteConflict } from "../common/write-conflict";
import { generateToken, hashToken } from "../common/tokens";
import { Prisma } from "../generated/prisma/client";
import { PrismaService } from "../prisma/prisma.service";
import { ACCESS_TTL_MS, REFRESH_TTL_MS } from "./auth.constants";
import type { IssuedTokens } from "./cookies";
import { LoginRateLimiter, type RateLimitResult } from "./login-rate-limiter.service";
import { PasswordService } from "./password.service";
import { createSession, revokeUserSessions } from "./sessions";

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

export type ChangePasswordOutcome =
  | { kind: "ok"; tokens: IssuedTokens }
  /** The current password was wrong. */
  | { kind: "bad_password" }
  | { kind: "rate_limited"; retryAfterSeconds: number }
  /** The password changed between the check and the update (a concurrent change won). */
  | { kind: "conflict" }
  /** The account no longer exists or was disabled. */
  | { kind: "invalid" };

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
      return this.loginFailed(reason, client, user?.id);
    }

    // Hash outside the transaction: argon2 takes tens of milliseconds.
    const upgradedHash = this.passwords.needsRehash(user.passwordHash)
      ? await this.passwords.hash(input.password)
      : null;

    const tokens = await this.prisma.$transaction(async (tx) => {
      // Since the checks above (argon2 runs in between), an admin may have disabled the account,
      // or the owner may have changed the password (which revokes every session). Lock the
      // user's row and re-check both, so a disable or password change either commits first (and
      // login fails as it would have) or waits for this transaction and then revokes the session
      // it creates. Without this, the new session would survive the disable (and come back on
      // re-enable) or the password change. FOR UPDATE rather than FOR SHARE: the rehash below
      // writes this row, and upgrading a shared lock while another writer waits would deadlock.
      const current = await tx.$queryRaw<
        { disabledAt: Date | null; passwordHash: string; mustChangePassword: number | boolean }[]
      >`
        SELECT disabledAt, passwordHash, mustChangePassword FROM \`User\` WHERE id = ${user.id} FOR UPDATE`;
      const row = current[0];
      if (!row || row.disabledAt !== null) return "disabled" as const;
      // The hash changed after it was verified: a password change, or another login of the same
      // user upgrading the hash (same password, new string). Verify against the current hash;
      // only the current password passes. Rare, so the argon2 work under the row lock is fine.
      const hashChanged = row.passwordHash !== user.passwordHash;
      if (hashChanged && !(await this.passwords.verify(row.passwordHash, input.password))) {
        return "bad_password" as const;
      }
      // Never overwrite a hash someone else wrote meanwhile; a later login upgrades it if needed.
      if (upgradedHash && !hashChanged) {
        await tx.user.update({ where: { id: user.id }, data: { passwordHash: upgradedHash } });
      }
      const issued = await createSession(tx, user.id, client, now);
      await this.audit.record(
        {
          actor: { type: "user", id: user.id },
          action: "auth.login",
          target: { type: "session", id: issued.sessionId },
          ...(upgradedHash && !hashChanged ? { metadata: { argon2ParamsUpgraded: true } } : {}),
          ...client,
        },
        tx,
      );
      return { tokens: issued.tokens, mustChangePassword: Boolean(row.mustChangePassword) };
    });
    if (tokens === "disabled" || tokens === "bad_password") {
      return this.loginFailed(tokens, client, user.id);
    }

    await this.limiter.resetEmail(user.email);
    return {
      kind: "ok",
      user: {
        id: user.id,
        email: user.email,
        role: user.role,
        mustChangePassword: tokens.mustChangePassword,
      },
      tokens: tokens.tokens,
    };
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
    return retryOnWriteConflict(() =>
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

  /**
   * Changes the signed-in user's own password. Every attempt is counted first (5 per user per 15
   * minutes), so an over-the-limit request does no argon2 work. A wrong current password is
   * audited and refused. On success, one transaction replaces the hash (only if it is still the
   * hash that was verified), revokes all the user's sessions including the current one, creates a
   * new session and writes the audit row. The caller sets the new cookies.
   *
   * Throws RateLimiterUnavailableError when Redis is down (the controller answers 503).
   */
  async changePassword(
    userId: string,
    input: ChangePasswordRequest,
    client: ClientInfo,
    now = new Date(),
  ): Promise<ChangePasswordOutcome> {
    const actor = { type: "user", id: userId } as const;
    const target = { type: "user", id: userId } as const;

    const hit = await this.limiter.hitPasswordChange(userId);
    if (!hit.allowed) {
      // Audited once per window, so repeated attempts can't flood the audit log.
      if (hit.firstOverLimit) {
        await this.audit.record({
          actor,
          action: "user.password_change_failed",
          target,
          metadata: { reason: "rate_limited" },
          ...client,
        });
      }
      return { kind: "rate_limited", retryAfterSeconds: hit.retryAfterSeconds };
    }

    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { id: true, passwordHash: true, disabledAt: true, mustChangePassword: true },
    });
    if (!user || user.disabledAt !== null) return { kind: "invalid" };

    if (!(await this.passwords.verify(user.passwordHash, input.currentPassword))) {
      await this.audit.record({
        actor,
        action: "user.password_change_failed",
        target,
        metadata: { reason: "bad_password" },
        ...client,
      });
      return { kind: "bad_password" };
    }

    // Hash outside the transaction: argon2 takes tens of milliseconds.
    const newHash = await this.passwords.hash(input.newPassword);
    const tokens = await this.prisma.$transaction(async (tx) => {
      // Compare-and-swap: the hash we verified against must still be current, and the account
      // must still be enabled (an admin may have disabled it while the new hash was computed;
      // without this, the new session would come back to life on re-enable).
      const changed = await tx.user.updateMany({
        where: { id: userId, passwordHash: user.passwordHash, disabledAt: null },
        // The flag is cleared by the same update that replaces the hash, so there is no moment
        // where the new password is set but the account is still restricted (or the reverse).
        data: { passwordHash: newHash, mustChangePassword: false },
      });
      if (changed.count === 0) {
        const current = await tx.user.findUnique({
          where: { id: userId },
          select: { disabledAt: true },
        });
        return !current || current.disabledAt !== null ? "invalid" : "conflict";
      }
      const sessionsRevoked = await revokeUserSessions(tx, userId, "password_change", now);
      const issued = await createSession(tx, userId, client, now);
      await this.audit.record(
        {
          actor,
          action: "user.password_changed",
          target,
          metadata: { sessionsRevoked, changeRequired: user.mustChangePassword },
          ...client,
        },
        tx,
      );
      return issued.tokens;
    });
    if (tokens === "invalid" || tokens === "conflict") return { kind: tokens };

    await this.limiter.resetPasswordChange(userId);
    return { kind: "ok", tokens };
  }

  /** The single failure path: the same 401 for every reason, audited with the reason only. */
  private async loginFailed(
    reason: "unknown_account" | "bad_password" | "disabled",
    client: ClientInfo,
    userId?: string,
  ): Promise<LoginOutcome> {
    await this.audit.record({
      actor: { type: "anonymous" },
      action: "auth.login_failed",
      // Nothing about an unknown email is stored, not even a hash.
      ...(userId ? { target: { type: "user", id: userId } } : {}),
      metadata: { reason },
      ...client,
    });
    return { kind: "invalid" };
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
}
