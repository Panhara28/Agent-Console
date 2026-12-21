import {
  type FindingExplanationResponse,
  FindingExplanationResponseSchema,
  type FindingFixResponse,
  FindingFixResponseSchema,
} from "@agent-console/shared";
import {
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from "@nestjs/common";
import type { AllFindingsQuery, Finding, FindingPage } from "@agent-console/shared";
import { isApproverRole } from "../access/access.decorators";
import { AuditService } from "../audit/audit.service";
import type { ClientInfo } from "../common/http";
import { PrismaService } from "../prisma/prisma.service";
import { fixChangeView } from "../runs/fix-change-view";
import { lockUser } from "../users/admin-lock";
import { FINDING_SELECT, findingPage, toFinding } from "./finding-records";

@Injectable()
export class FindingsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
  ) {}

  list(query: AllFindingsQuery): Promise<FindingPage> {
    return findingPage(this.prisma, query, "desc");
  }

  async get(id: string): Promise<Finding> {
    const row = await this.prisma.finding.findUnique({ where: { id }, select: FINDING_SELECT });
    if (!row) throw new NotFoundException("Finding not found");
    return toFinding(row);
  }

  /** The latest explanation of a finding, and the latest explain run (which may still be active). */
  async explanation(findingId: string): Promise<FindingExplanationResponse> {
    await this.get(findingId);
    const [explanation, run] = await Promise.all([
      this.prisma.findingExplanation.findFirst({
        where: { findingId },
        orderBy: { id: "desc" },
        select: { runId: true, exploitable: true, text: true, createdAt: true },
      }),
      this.prisma.run.findFirst({
        where: { findingId, type: "explain_finding" },
        orderBy: { id: "desc" },
        select: { id: true, status: true },
      }),
    ]);
    return FindingExplanationResponseSchema.parse({
      explanation: explanation && {
        ...explanation,
        createdAt: explanation.createdAt.toISOString(),
      },
      run,
    });
  }

  /** The latest plan_fix run of a finding, its plan, and the run that carries the plan out. */
  async fix(findingId: string): Promise<FindingFixResponse> {
    await this.get(findingId);
    const run = await this.prisma.run.findFirst({
      where: { findingId, type: "plan_fix" },
      orderBy: { id: "desc" },
      select: {
        id: true,
        status: true,
        fixPlan: {
          select: {
            status: true,
            summary: true,
            text: true,
            files: true,
            createdAt: true,
            implementRunId: true,
          },
        },
      },
    });
    const fixPlan = run?.fixPlan ?? null;
    const implementRun = fixPlan?.implementRunId
      ? await this.prisma.run.findUnique({
          where: { id: fixPlan.implementRunId },
          select: { id: true, status: true },
        })
      : null;
    return FindingFixResponseSchema.parse({
      planRun: run ? { id: run.id, status: run.status } : null,
      plan: fixPlan && {
        status: fixPlan.status,
        summary: fixPlan.summary,
        text: fixPlan.text,
        files: fixPlan.files,
        createdAt: fixPlan.createdAt.toISOString(),
      },
      implementRun,
      change: await fixChangeView(this.prisma, fixPlan?.implementRunId ?? null, fixPlan?.files),
    });
  }

  /** Accepts the risk of an open finding. The reason is kept in the audit log. */
  async ignore(id: string, reason: string, userId: string, client: ClientInfo): Promise<Finding> {
    return this.prisma.$transaction(async (tx) => {
      // The role may have changed since the access guard read it.
      const user = await lockUser(tx, userId);
      if (!user || user.disabledAt !== null || !isApproverRole(user.role)) {
        throw new ForbiddenException();
      }
      // Only an open finding changes, so two requests can't both record a reason.
      const { count } = await tx.finding.updateMany({
        where: { id, status: "open" },
        data: { status: "ignored" },
      });
      const row = await tx.finding.findUnique({ where: { id }, select: FINDING_SELECT });
      if (!row) throw new NotFoundException("Finding not found");
      if (count === 0) throw new ConflictException("Only an open finding can be ignored");
      await this.audit.record(
        {
          actor: { type: "user", id: userId },
          action: "finding.ignored",
          target: { type: "finding", id },
          metadata: { repositoryId: row.repositoryId, runId: row.runId, reason },
          ...client,
        },
        tx,
      );
      return toFinding(row);
    });
  }
}
