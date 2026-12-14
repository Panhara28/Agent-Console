import type { ClientInfo } from "../common/http";
import { generateToken, hashToken } from "../common/tokens";
import type { Prisma } from "../generated/prisma/client";
import { ACCESS_TTL_MS, REFRESH_TTL_MS, SESSION_TTL_MS } from "./auth.constants";
import type { IssuedTokens } from "./cookies";

/** New session with its first access and refresh tokens. Only the tokens' hashes are stored. */
export async function createSession(
  tx: Prisma.TransactionClient,
  userId: string,
  client: ClientInfo,
  now: Date,
): Promise<{ sessionId: string; tokens: IssuedTokens }> {
  const accessToken = generateToken();
  const refreshToken = generateToken();
  const expiresAt = new Date(now.getTime() + SESSION_TTL_MS);
  const accessExpiresAt = new Date(Math.min(now.getTime() + ACCESS_TTL_MS, expiresAt.getTime()));
  const refreshExpiresAt = new Date(Math.min(now.getTime() + REFRESH_TTL_MS, expiresAt.getTime()));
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

/** Revokes every live session of a user. Returns how many were revoked. */
export async function revokeUserSessions(
  tx: Prisma.TransactionClient,
  userId: string,
  reason: string,
  now: Date,
): Promise<number> {
  const result = await tx.session.updateMany({
    where: { userId, revokedAt: null },
    data: { revokedAt: now, revokedReason: reason },
  });
  return result.count;
}
