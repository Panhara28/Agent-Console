import type { AuditService } from "../audit/audit.service";
import type { Prisma } from "../generated/prisma/client";
import { reopenFinding } from "./reopen-finding";

/**
 * What a fix's pull request being closed or merged does to its finding. Called when GitHub says
 * the state changed, and when we link a pull request that was already closed. A close gives the
 * finding back only while this run is the finding's latest fix: an older, stale pull request
 * can't undo a newer one. A merge marks it fixed, and says when the head isn't the commit we pushed.
 */
export async function settleFinding(
  tx: Prisma.TransactionClient,
  audit: AuditService,
  fix: {
    runId: string;
    findingId: string;
    number: number;
    state: "open" | "closed" | "merged";
    headSha: string;
    pushedSha: string | null;
  },
): Promise<void> {
  if (fix.state === "open") return;
  const latest = await tx.run.findFirst({
    where: { findingId: fix.findingId, type: "implement_fix" },
    orderBy: { id: "desc" },
    select: { id: true },
  });
  if (latest?.id !== fix.runId) return;
  if (fix.state === "closed") {
    await reopenFinding(tx, audit, fix.findingId, fix.runId, "pull_request_closed");
    return;
  }
  // Merged: the finding is fixed, whether or not it had been given back in between.
  const moved = await tx.finding.updateMany({
    where: { id: fix.findingId, status: { in: ["fixing", "open"] } },
    data: { status: "fixed" },
  });
  if (moved.count !== 1) return;
  await audit.record(
    {
      actor: { type: "system", id: "github" },
      action: "finding.status_changed",
      target: { type: "finding", id: fix.findingId },
      metadata: {
        to: "fixed",
        runId: fix.runId,
        reason: "pull_request_merged",
        number: fix.number,
        ...(fix.pushedSha !== null && fix.pushedSha !== fix.headSha ? { headChanged: true } : {}),
      },
    },
    tx,
  );
}
