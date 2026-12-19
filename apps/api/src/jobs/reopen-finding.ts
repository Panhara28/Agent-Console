import type { AuditService } from "../audit/audit.service";
import type { Prisma } from "../generated/prisma/client";

/**
 * `fixing` back to `open`. Conditional, so a finding that moved on is left as it is. The caller's
 * transaction decides whether it counts.
 */
export async function reopenFinding(
  tx: Prisma.TransactionClient,
  audit: AuditService,
  findingId: string,
  runId: string,
  reason: string,
): Promise<void> {
  const moved = await tx.finding.updateMany({
    where: { id: findingId, status: "fixing" },
    data: { status: "open" },
  });
  if (moved.count !== 1) return;
  await audit.record(
    {
      actor: { type: "system", id: "fixes" },
      action: "finding.status_changed",
      target: { type: "finding", id: findingId },
      metadata: { from: "fixing", to: "open", runId, reason },
    },
    tx,
  );
}
