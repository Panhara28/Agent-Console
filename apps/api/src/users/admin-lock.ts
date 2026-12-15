import { ConflictException, ForbiddenException, NotFoundException } from "@nestjs/common";
import { type Role, RoleSchema } from "@agent-console/shared";
import type { Prisma } from "../generated/prisma/client";

export const LAST_ADMIN_MESSAGE = "At least one active admin must remain";

export interface LockedUser {
  id: string;
  role: Role;
  disabledAt: Date | null;
}

/**
 * Locks every active admin row (`FOR UPDATE`) and returns their ids. It must be the first
 * statement of an interactive transaction.
 *
 * Scope: it uses the `User(role, disabledAt)` index, so InnoDB locks the active admins' rows, their
 * index entries, and the gaps at both ends of that index range, not the whole table (pinned by
 * test/admin-lock-scope.e2e-spec.ts). `role` is an ENUM, stored in the index by its position
 * (viewer < operator < approver < admin), and NULL `disabledAt` sorts first, so the gap below the
 * range borders the index entry just below (admin, NULL): the highest-dated disabled approver if
 * there is one, otherwise the last active approver. A change that lands in that gap (for example
 * creating or enabling an approver when no approver is disabled) may wait the few milliseconds
 * the lock is held. On a very small table the optimizer may still choose a
 * full scan and lock every row, as before the index; that is just as correct, only wider.
 *
 * Order and deadlocks: every caller takes these locks first, in index order, so concurrent admin
 * changes normally queue. A holder that then promotes or re-enables an account whose id sorts
 * before the first active admin inserts into the gap a waiter is queued on, and InnoDB breaks
 * that deadlock by rolling one back (1213); callers wrap the transaction in retryOnWriteConflict,
 * which runs it again (test/write-conflict-retry.e2e-spec.ts).
 *
 * `FOR UPDATE` is a current read: after waiting, it sees what the other transaction committed.
 * Tagged template with constants only, never an Unsafe variant.
 */
export async function lockActiveAdmins(tx: Prisma.TransactionClient): Promise<string[]> {
  const rows = await tx.$queryRaw<{ id: string }[]>`
    SELECT id FROM \`User\` WHERE role = 'admin' AND disabledAt IS NULL ORDER BY id FOR UPDATE`;
  return rows.map((row) => row.id);
}

/** Locks one user row and reads its current role and status. Null if it doesn't exist. */
export async function lockUser(
  tx: Prisma.TransactionClient,
  id: string,
): Promise<LockedUser | null> {
  const rows = await tx.$queryRaw<{ id: string; role: string; disabledAt: Date | null }[]>`
    SELECT id, role, disabledAt FROM \`User\` WHERE id = ${id} FOR UPDATE`;
  const row = rows[0];
  return row ? { id: row.id, role: RoleSchema.parse(row.role), disabledAt: row.disabledAt } : null;
}

export function isActiveAdmin(user: LockedUser): boolean {
  return user.role === "admin" && user.disabledAt === null;
}

/**
 * The checks every admin-removing change shares, run under the admin lock (so they see the
 * committed state) in this order:
 *
 * 1. Lock the active admins, then the target (404 if missing).
 * 2. If the change would remove an active admin and at most one is left: 409. This comes before
 *    the actor check on purpose. In a race between two admins acting on each other, the loser's
 *    actor was just removed, so checking the actor first would turn the "last admin" refusal into
 *    a 403 and make the 409 unreachable (the actor and a different target are both in the set, so
 *    the set can never be smaller than two for an actor who is still an admin).
 * 3. The actor must still be an active admin (403): a request that passed the access guard just
 *    before the actor was demoted or disabled must not go through.
 *
 * Returns the locked target and the number of active admins.
 */
export async function lockForAdminChange(
  tx: Prisma.TransactionClient,
  actorId: string,
  targetId: string,
  removesActiveAdmin: (target: LockedUser) => boolean,
): Promise<LockedUser> {
  const admins = await lockActiveAdmins(tx);
  const target = await lockUser(tx, targetId);
  if (!target) throw new NotFoundException("User not found");
  if (removesActiveAdmin(target) && admins.length <= 1) {
    throw new ConflictException(LAST_ADMIN_MESSAGE);
  }
  if (!admins.includes(actorId)) throw new ForbiddenException();
  return target;
}

/**
 * For creating a user: re-checks, inside the
 * transaction, that the actor is still an active admin. The access guard read the role before
 * the request's argon2 work, so an admin demoted or disabled in the meantime could otherwise
 * still commit. `FOR SHARE` conflicts with the `FOR UPDATE` taken by demote and disable, so the
 * two serialise, and after waiting this read sees the committed result. Must be the first
 * statement of the transaction.
 */
export async function assertActorIsActiveAdmin(
  tx: Prisma.TransactionClient,
  actorId: string,
): Promise<void> {
  const rows = await tx.$queryRaw<{ role: string; disabledAt: Date | null }[]>`
    SELECT role, disabledAt FROM \`User\` WHERE id = ${actorId} FOR SHARE`;
  const row = rows[0];
  if (!row || row.role !== "admin" || row.disabledAt !== null) throw new ForbiddenException();
}
