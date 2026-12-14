import { ConflictException, Injectable } from "@nestjs/common";
import type {
  CreateUserRequest,
  UserListQuery,
  UserPage,
  UserSummary,
} from "@agent-console/shared";
import { UserPageSchema } from "@agent-console/shared";
import { AuditService } from "../audit/audit.service";
import { PasswordService } from "../auth/password.service";
import type { ClientInfo } from "../common/http";
import { Prisma } from "../generated/prisma/client";
import { PrismaService } from "../prisma/prisma.service";

export const EMAIL_EXISTS_MESSAGE = "A user with this email already exists";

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
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly passwords: PasswordService,
  ) {}

  /**
   * Creates a user with the admin-chosen initial password. The email is already normalised by
   * the shared EmailSchema; the lookup uses the database collation, so any spelling it treats as
   * equal is refused. Admin-only, so saying the email exists is acceptable (409). The argon2
   * hash is computed outside the transaction. The user and its user.created row commit together.
   * The password is never written to the audit log.
   */
  async create(
    input: CreateUserRequest,
    actorId: string,
    client: ClientInfo,
  ): Promise<UserSummary> {
    const existing = await this.prisma.user.findUnique({
      where: { email: input.email },
      select: { id: true },
    });
    if (existing) throw new ConflictException(EMAIL_EXISTS_MESSAGE);

    const passwordHash = await this.passwords.hash(input.password);
    try {
      return await this.prisma.$transaction(async (tx) => {
        const user = await tx.user.create({
          data: { email: input.email, passwordHash, role: input.role },
          select: USER_SUMMARY_SELECT,
        });
        await this.audit.record(
          {
            actor: { type: "user", id: actorId },
            action: "user.created",
            target: { type: "user", id: user.id },
            metadata: { role: user.role },
            ...client,
          },
          tx,
        );
        return toUserSummary(user);
      });
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
        throw new ConflictException(EMAIL_EXISTS_MESSAGE);
      }
      throw err;
    }
  }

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
