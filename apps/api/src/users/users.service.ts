import { Injectable } from "@nestjs/common";
import type { UserListQuery, UserPage, UserSummary } from "@agent-console/shared";
import { UserPageSchema } from "@agent-console/shared";
import { PrismaService } from "../prisma/prisma.service";

/** Exactly the UserSummary fields. Never the password hash. */
export const USER_SUMMARY_SELECT = {
  id: true,
  email: true,
  role: true,
  disabledAt: true,
  createdAt: true,
} as const;

export interface UserSummaryRow {
  id: string;
  email: string;
  role: UserSummary["role"];
  disabledAt: Date | null;
  createdAt: Date;
}

export function toUserSummary(row: UserSummaryRow): UserSummary {
  return {
    id: row.id,
    email: row.email,
    role: row.role,
    disabledAt: row.disabledAt ? row.disabledAt.toISOString() : null,
    createdAt: row.createdAt.toISOString(),
  };
}

@Injectable()
export class UsersService {
  constructor(private readonly prisma: PrismaService) {}

  /** Oldest first (uuid v7 order) with an exclusive id cursor. */
  async list(query: UserListQuery): Promise<UserPage> {
    const rows = await this.prisma.user.findMany({
      where: {
        ...(query.cursor ? { id: { gt: query.cursor } } : {}),
        ...(query.role ? { role: query.role } : {}),
        ...(query.status === "active" ? { disabledAt: null } : {}),
        ...(query.status === "disabled" ? { disabledAt: { not: null } } : {}),
      },
      orderBy: { id: "asc" },
      take: query.limit + 1,
      select: USER_SUMMARY_SELECT,
    });
    const page = rows.slice(0, query.limit);
    const last = page.at(-1);
    return UserPageSchema.parse({
      items: page.map(toUserSummary),
      nextCursor: rows.length > query.limit && last ? last.id : null,
    });
  }
}
