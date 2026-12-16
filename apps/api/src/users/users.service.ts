import {
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from "@nestjs/common";
import type {
  CreateUserRequest,
  Role,
  UserListQuery,
  UserPage,
  UserSummary,
} from "@agent-console/shared";
import { UserPageSchema } from "@agent-console/shared";
import { isOperatorRole } from "../access/access.decorators";
import { AuditService } from "../audit/audit.service";
import { revokeUserSessions } from "../auth/sessions";
import { PasswordService } from "../auth/password.service";
import type { ClientInfo } from "../common/http";
import { retryOnWriteConflict } from "../common/write-conflict";
import { Prisma } from "../generated/prisma/client";
import { JobsService } from "../jobs/jobs.service";
import { PrismaService } from "../prisma/prisma.service";
import {
  assertActorIsActiveAdmin,
  isActiveAdmin,
  lockActiveAdmins,
  lockForAdminChange,
} from "./admin-lock";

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
    private readonly jobs: JobsService,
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
      return await retryOnWriteConflict(() =>
        this.prisma.$transaction(async (tx) => {
          // The actor may have been demoted or disabled while the password was hashed.
          await assertActorIsActiveAdmin(tx, actorId);
          const user = await tx.user.create({
            // The admin knows this password, so the user must replace it before doing anything else.
            data: { email: input.email, passwordHash, role: input.role, mustChangePassword: true },
            select: USER_SUMMARY_SELECT,
          });
          await this.audit.record(
            {
              actor: { type: "user", id: actorId },
              action: "user.created",
              target: { type: "user", id: user.id },
              metadata: { role: user.role, changeRequired: true },
              ...client,
            },
            tx,
          );
          return toUserSummary(user);
        }),
      );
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

  /**
   * Changes a user's role. Nobody can change their own role (403, checked before any database
   * work). The change runs under the active-admin lock; see lockForAdminChange. A role change
   * doesn't touch sessions: SessionResolver reads the role from the database on every request.
   * Setting the role a user already has is a 200 with no audit row.
   *
   * A role that can't start reviews also cancels the ones the user has queued, as disable does.
   */
  async changeRole(
    id: string,
    role: Role,
    actorId: string,
    client: ClientInfo,
  ): Promise<UserSummary> {
    if (id === actorId) throw new ForbiddenException("You can't change your own role");
    const user = await retryOnWriteConflict(() =>
      this.prisma.$transaction(async (tx) => {
        const target = await lockForAdminChange(
          tx,
          actorId,
          id,
          (user) => isActiveAdmin(user) && role !== "admin",
        );
        if (target.role === role) {
          return toUserSummary(
            await tx.user.findUniqueOrThrow({ where: { id }, select: USER_SUMMARY_SELECT }),
          );
        }
        const updated = await tx.user.update({
          where: { id },
          data: { role },
          select: USER_SUMMARY_SELECT,
        });
        await this.audit.record(
          {
            actor: { type: "user", id: actorId },
            action: "user.role_changed",
            target: { type: "user", id },
            metadata: { from: target.role, to: role },
            ...client,
          },
          tx,
        );
        return toUserSummary(updated);
      }),
    );
    if (!isOperatorRole(role)) await this.jobs.cancelQueuedOf(id);
    return user;
  }

  /**
   * Disables an account and revokes all its sessions in the same transaction, so old cookies and
   * refresh tokens stop working at once and enabling later doesn't bring them back. Nobody can
   * disable themselves (403). Runs under the active-admin lock (409 for the last active admin).
   * Already disabled is a 200 with no audit row.
   *
   * Reviews the user had queued are cancelled afterwards, outside the transaction: a busy job must
   * not delay the commit or undo it. A review that is already running goes on.
   */
  async disable(
    id: string,
    actorId: string,
    client: ClientInfo,
    now = new Date(),
  ): Promise<UserSummary> {
    if (id === actorId) throw new ForbiddenException("You can't disable your own account");
    const user = await retryOnWriteConflict(() =>
      this.prisma.$transaction(async (tx) => {
        const target = await lockForAdminChange(tx, actorId, id, isActiveAdmin);
        if (target.disabledAt !== null) {
          return toUserSummary(
            await tx.user.findUniqueOrThrow({ where: { id }, select: USER_SUMMARY_SELECT }),
          );
        }
        const updated = await tx.user.update({
          where: { id },
          data: { disabledAt: now },
          select: USER_SUMMARY_SELECT,
        });
        const sessionsRevoked = await revokeUserSessions(tx, id, "user_disabled", now);
        await this.audit.record(
          {
            actor: { type: "user", id: actorId },
            action: "user.disabled",
            target: { type: "user", id },
            metadata: { sessionsRevoked },
            ...client,
          },
          tx,
        );
        return toUserSummary(updated);
      }),
    );
    await this.jobs.cancelQueuedOf(id);
    return user;
  }

  /**
   * Re-enables an account. It can't remove an admin, but it still takes the active-admin lock
   * first, like disable and role change (index order: role, disabledAt, id), to re-check that
   * the actor is still an active admin, so it queues behind them instead of locking rows in a
   * different order. It never restores revoked sessions: the user has to log in again. Already
   * enabled is a 200 with no audit row.
   */
  async enable(id: string, actorId: string, client: ClientInfo): Promise<UserSummary> {
    return retryOnWriteConflict(() =>
      this.prisma.$transaction(async (tx) => {
        // The actor may have been demoted or disabled after the access guard ran.
        const admins = await lockActiveAdmins(tx);
        if (!admins.includes(actorId)) throw new ForbiddenException();
        const changed = await tx.user.updateMany({
          where: { id, disabledAt: { not: null } },
          data: { disabledAt: null },
        });
        const user = await tx.user.findUnique({ where: { id }, select: USER_SUMMARY_SELECT });
        if (!user) throw new NotFoundException("User not found");
        if (changed.count > 0) {
          await this.audit.record(
            {
              actor: { type: "user", id: actorId },
              action: "user.enabled",
              target: { type: "user", id },
              ...client,
            },
            tx,
          );
        }
        return toUserSummary(user);
      }),
    );
  }
}
