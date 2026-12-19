import { Injectable } from "@nestjs/common";
import { AuditService } from "../audit/audit.service";
import { retryOnWriteConflict } from "../common/write-conflict";
import { PrismaService } from "../prisma/prisma.service";
import { FIX_PLAN_TTL_MS } from "./job-policy";
import { reopenFinding } from "./reopen-finding";

const PLANS_PER_SWEEP = 50;

/** A plan that nobody decided in time expires, and its finding can be fixed again. */
@Injectable()
export class FixPlanExpiry {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
  ) {}

  /** Returns how many plans expired. Each one is checked again under the repository's lock. */
  async expireDue(now: Date): Promise<number> {
    const before = new Date(now.getTime() - FIX_PLAN_TTL_MS);
    const due = await this.prisma.fixPlan.findMany({
      where: { status: "awaiting_approval", createdAt: { lte: before } },
      orderBy: { id: "asc" },
      take: PLANS_PER_SWEEP,
      select: { id: true, findingId: true, runId: true, run: { select: { repositoryId: true } } },
    });
    let expired = 0;
    for (const plan of due) {
      const done = await retryOnWriteConflict(() =>
        this.prisma.$transaction(async (tx) => {
          // The repository first, like every change that decides a plan.
          const { repositoryId } = plan.run;
          await tx.$queryRaw`SELECT id FROM \`Repository\` WHERE id = ${repositoryId} FOR UPDATE`;
          const moved = await tx.fixPlan.updateMany({
            where: { id: plan.id, status: "awaiting_approval", createdAt: { lte: before } },
            data: { status: "expired" },
          });
          if (moved.count !== 1) return false;
          await this.audit.record(
            {
              actor: { type: "system", id: "fixes" },
              action: "fix_plan.expired",
              target: { type: "run", id: plan.runId },
              metadata: { findingId: plan.findingId },
            },
            tx,
          );
          await reopenFinding(tx, this.audit, plan.findingId, plan.runId, "expired");
          return true;
        }),
      );
      if (done) expired++;
    }
    return expired;
  }
}
