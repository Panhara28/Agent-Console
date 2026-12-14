import { ConflictException, ForbiddenException, NotFoundException } from "@nestjs/common";
import type { Prisma } from "../generated/prisma/client";
import { isActiveAdmin, lockForAdminChange, type LockedUser } from "./admin-lock";

/** A transaction whose two locking reads return the given rows, in order. */
function txWith(admins: string[], target: LockedUser | null): Prisma.TransactionClient {
  const queryRaw = jest
    .fn()
    .mockResolvedValueOnce(admins.map((id) => ({ id })))
    .mockResolvedValueOnce(
      target ? [{ id: target.id, role: target.role, disabledAt: target.disabledAt }] : [],
    );
  return { $queryRaw: queryRaw } as unknown as Prisma.TransactionClient;
}

const adminB: LockedUser = { id: "b", role: "admin", disabledAt: null };
const removes = isActiveAdmin;

describe("lockForAdminChange", () => {
  it("returns the target when the actor is an admin and another admin remains", async () => {
    await expect(
      lockForAdminChange(txWith(["a", "b"], adminB), "a", "b", removes),
    ).resolves.toEqual(adminB);
  });

  it("answers 404 for a missing target", async () => {
    await expect(lockForAdminChange(txWith(["a"], null), "a", "x", removes)).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });

  it("answers 409 when the change would remove the last active admin", async () => {
    await expect(
      lockForAdminChange(txWith(["b"], adminB), "a", "b", removes),
    ).rejects.toBeInstanceOf(ConflictException);
  });

  it("answers 409, not 403, for an actor who was just removed, so a race loser sees 409", async () => {
    // A and B act on each other; A won, so only A is left and B's request targets A.
    const adminA: LockedUser = { id: "a", role: "admin", disabledAt: null };
    await expect(
      lockForAdminChange(txWith(["a"], adminA), "b", "a", removes),
    ).rejects.toBeInstanceOf(ConflictException);
  });

  it("answers 403 when the actor is no longer an active admin and others remain", async () => {
    await expect(
      lockForAdminChange(txWith(["x", "y", "b"], adminB), "gone", "b", removes),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });

  it("doesn't count a change that removes no active admin against the last-admin rule", async () => {
    const viewer: LockedUser = { id: "v", role: "viewer", disabledAt: null };
    await expect(lockForAdminChange(txWith(["a"], viewer), "a", "v", removes)).resolves.toEqual(
      viewer,
    );
  });

  it("treats a disabled admin as not active", () => {
    expect(isActiveAdmin({ id: "d", role: "admin", disabledAt: new Date() })).toBe(false);
  });
});
