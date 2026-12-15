import { Injectable } from "@nestjs/common";
import type { RequestAuth } from "../common/http";
import { hashToken } from "../common/tokens";
import { PrismaService } from "../prisma/prisma.service";

/** Turns an access token into the current principal, or null if it isn't valid right now. */
@Injectable()
export class SessionResolver {
  constructor(private readonly prisma: PrismaService) {}

  async resolve(accessToken: string, now = new Date()): Promise<RequestAuth | null> {
    const session = await this.prisma.session.findUnique({
      where: { accessTokenHash: hashToken(accessToken) },
      select: {
        id: true,
        revokedAt: true,
        accessExpiresAt: true,
        expiresAt: true,
        user: {
          select: { id: true, email: true, role: true, disabledAt: true, mustChangePassword: true },
        },
      },
    });
    if (
      !session ||
      session.revokedAt !== null ||
      session.accessExpiresAt <= now ||
      session.expiresAt <= now ||
      session.user.disabledAt !== null
    ) {
      return null;
    }
    return {
      userId: session.user.id,
      email: session.user.email,
      role: session.user.role,
      sessionId: session.id,
      mustChangePassword: session.user.mustChangePassword,
    };
  }
}
