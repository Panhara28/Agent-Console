import {
  ConflictException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
} from "@nestjs/common";
import {
  EXPLANATION_ALREADY_ACTIVE,
  FINDING_NOT_OPEN,
  FIX_ALREADY_ACTIVE,
  type FindingListQuery,
  type FindingPage,
  type JobLimits,
  REVIEW_ALREADY_ACTIVE,
  REVIEW_LIMIT_REACHED,
  type Run,
  type RunFixResponse,
  RunFixResponseSchema,
  type RunListQuery,
  type RunPage,
  RunPageSchema,
  RunSchema,
  type RunType,
} from "@agent-console/shared";
import { isOperatorRole } from "../access/access.decorators";
import { AuditService } from "../audit/audit.service";
import type { ClientInfo } from "../common/http";
import { APP_CONFIG } from "../config/config.module";
import type { AppConfig } from "../config/env";
import { findingPage } from "../findings/finding-records";
import type { Prisma } from "../generated/prisma/client";
import { GitHubAppClient } from "../github/github-app.client";
import { type IdempotentResponse, IdempotencyService } from "../idempotency/idempotency.service";
import { JobDispatcher } from "../jobs/job-dispatcher.service";
import {
  type DailyBudgets,
  EXPLAIN_LIMITS,
  MAX_ACTIVE_REVIEWS_PER_USER,
  MAX_REVIEWS_PER_USER_PER_HOUR,
  PLAN_FIX_LIMITS,
  SECURITY_REVIEW_LIMITS,
} from "../jobs/job-policy";
import { DAILY_BUDGETS, spentToday } from "../jobs/budgets";
import { PrismaService } from "../prisma/prisma.service";
import { lockUser } from "../users/admin-lock";

/** Exactly the Run fields. A job's raw result and lease are never selected here. */
const RUN_SELECT = {
  id: true,
  repositoryId: true,
  repository: { select: { owner: true, name: true } },
  startedById: true,
  type: true,
  findingId: true,
  status: true,
  stage: true,
  commitSha: true,
  costUsd: true,
  createdAt: true,
  startedAt: true,
  finishedAt: true,
  jobs: { orderBy: { id: "desc" }, take: 1, select: { failureReason: true } },
} satisfies Prisma.RunSelect;

function toRun({ jobs, ...row }: Prisma.RunGetPayload<{ select: typeof RUN_SELECT }>): Run {
  return RunSchema.parse({
    ...row,
    costUsd: row.costUsd.toNumber(),
    failureReason: jobs[0]?.failureReason ?? null,
    createdAt: row.createdAt.toISOString(),
    startedAt: row.startedAt?.toISOString() ?? null,
    finishedAt: row.finishedAt?.toISOString() ?? null,
  });
}

const ACTIVE = { status: { in: ["queued", "running"] } } satisfies Prisma.RunWhereInput;

function limitReached(message: string): HttpException {
  return new HttpException(
    { statusCode: 429, error: "Too Many Requests", message, code: REVIEW_LIMIT_REACHED },
    HttpStatus.TOO_MANY_REQUESTS,
  );
}

@Injectable()
export class RunsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly idempotency: IdempotencyService,
    private readonly audit: AuditService,
    private readonly dispatcher: JobDispatcher,
    private readonly github: GitHubAppClient,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(DAILY_BUDGETS) private readonly budgets: DailyBudgets,
  ) {}

  /** Queues a security review of the default branch. The commit is chosen when the job starts. */
  async startSecurityReview(
    repositoryId: string,
    userId: string,
    key: string,
    client: ClientInfo,
  ): Promise<IdempotentResponse<Run>> {
    return this.queue(
      { route: "/repositories/:id/security-reviews", id: repositoryId, userId, key },
      async () => repositoryId,
      (tx) => this.createReview(tx, repositoryId, userId, client),
    );
  }

  /** Queues an explanation of a finding, reading the commit that was reviewed. */
  async startExplanation(
    findingId: string,
    userId: string,
    key: string,
    client: ClientInfo,
  ): Promise<IdempotentResponse<Run>> {
    return this.queue(
      { route: "/findings/:id/explain", id: findingId, userId, key },
      async () => {
        // A finding never moves to another repository, so this can be read before the locks.
        const finding = await this.prisma.finding.findUnique({
          where: { id: findingId },
          select: { repositoryId: true },
        });
        if (!finding) throw new NotFoundException("Finding not found");
        return finding.repositoryId;
      },
      (tx) => this.createExplanation(tx, findingId, userId, client),
    );
  }

  /** Queues a plan for fixing a finding, reading the commit that was reviewed. */
  async startFix(
    findingId: string,
    userId: string,
    key: string,
    client: ClientInfo,
  ): Promise<IdempotentResponse<Run>> {
    return this.queue(
      { route: "/findings/:id/fix", id: findingId, userId, key },
      () => this.repositoryOfFinding(findingId),
      (tx) => this.createFixPlan(tx, findingId, userId, client),
    );
  }

  /** A finding never moves to another repository, so this can be read before the locks. */
  private async repositoryOfFinding(findingId: string): Promise<string> {
    const finding = await this.prisma.finding.findUnique({
      where: { id: findingId },
      select: { repositoryId: true },
    });
    if (!finding) throw new NotFoundException("Finding not found");
    return finding.repositoryId;
  }

  /** The plan, and the run that carries it out, of a fix run. */
  async fix(runId: string): Promise<RunFixResponse> {
    const run = await this.prisma.run.findUnique({
      where: { id: runId },
      select: {
        id: true,
        type: true,
        findingId: true,
        fixPlan: true,
        implementsPlan: { select: { runId: true, implementRunId: true } },
      },
    });
    const plan = run?.type === "implement_fix" ? null : (run?.fixPlan ?? null);
    const planRunId = run?.type === "plan_fix" ? run.id : (run?.implementsPlan?.runId ?? null);
    if (!run || !run.findingId || !planRunId) throw new NotFoundException("Run isn't a fix");
    const row =
      plan ??
      (run.type === "implement_fix"
        ? await this.prisma.fixPlan.findUnique({ where: { runId: planRunId } })
        : null);
    return RunFixResponseSchema.parse({
      findingId: run.findingId,
      planRunId,
      plan: row && {
        status: row.status,
        summary: row.summary,
        text: row.text,
        files: row.files,
        createdAt: row.createdAt.toISOString(),
      },
      implementRunId: row?.implementRunId ?? null,
    });
  }

  private async queue(
    request: { route: string; id: string; userId: string; key: string },
    repositoryOf: () => Promise<string>,
    create: (tx: Prisma.TransactionClient) => Promise<{ run: Run; jobId: string }>,
  ): Promise<IdempotentResponse<Run>> {
    const { route, id, userId, key } = request;
    if (this.config.WORKER_API_TOKEN === undefined || !this.github.configured) {
      throw new ServiceUnavailableException("Agent jobs are off");
    }
    const repositoryId = await repositoryOf();
    let jobId: string | undefined;
    const response = await this.idempotency.run<Run>(
      {
        userId,
        method: "POST",
        route,
        key,
        params: { id },
        body: {},
      },
      {
        authorize: async (tx) => {
          // Runs again after a deadlock, whose job was rolled back.
          jobId = undefined;
          // Exclusive, so one user's starts are counted one after the other. Then the repository,
          // in the order every other change uses. Both come before the first plain read, which
          // fixes what the counts below can see.
          const user = await lockUser(tx, userId);
          if (!user || user.disabledAt !== null || !isOperatorRole(user.role)) {
            throw new ForbiddenException();
          }
          await tx.$queryRaw`SELECT id FROM \`Repository\` WHERE id = ${repositoryId} FOR UPDATE`;
          // Shared by all repositories, so two starts can't both take the last of the total
          // budget. Still before any plain read: the sums below then see every committed job.
          await tx.$queryRaw`SELECT id FROM \`BudgetLock\` WHERE id = 1 FOR UPDATE`;
        },
        apply: async (tx) => {
          const created = await create(tx);
          jobId = created.jobId;
          return { status: HttpStatus.ACCEPTED, body: created.run };
        },
      },
    );
    // Unset for a replayed answer. If this fails, the sweeper adds the job.
    if (jobId !== undefined) await this.dispatcher.dispatch(jobId);
    return response;
  }

  async list(query: RunListQuery): Promise<RunPage> {
    const rows = await this.prisma.run.findMany({
      where: {
        ...(query.cursor ? { id: { lt: query.cursor } } : {}),
        ...(query.repositoryId ? { repositoryId: query.repositoryId } : {}),
        ...(query.status ? { status: query.status } : {}),
      },
      orderBy: { id: "desc" },
      take: query.limit + 1,
      select: RUN_SELECT,
    });
    const page = rows.slice(0, query.limit);
    return RunPageSchema.parse({
      items: page.map(toRun),
      nextCursor: rows.length > query.limit ? (page.at(-1)?.id ?? null) : null,
    });
  }

  async get(id: string): Promise<Run> {
    const row = await this.prisma.run.findUnique({ where: { id }, select: RUN_SELECT });
    if (!row) throw new NotFoundException("Run not found");
    return toRun(row);
  }

  async findings(runId: string, query: FindingListQuery): Promise<FindingPage> {
    const run = await this.prisma.run.findUnique({ where: { id: runId }, select: { id: true } });
    if (!run) throw new NotFoundException("Run not found");
    return findingPage(this.prisma, { ...query, runId }, "asc");
  }

  private async createReview(
    tx: Prisma.TransactionClient,
    repositoryId: string,
    userId: string,
    client: ClientInfo,
  ): Promise<{ run: Run; jobId: string }> {
    await this.usableRepository(tx, repositoryId);
    const where = { repositoryId, type: "security_review", ...ACTIVE } as const;
    if ((await tx.run.count({ where })) > 0) {
      throw new ConflictException({
        statusCode: 409,
        error: "Conflict",
        message: "This repository already has a review queued or running",
        code: REVIEW_ALREADY_ACTIVE,
      });
    }
    return this.createRun(tx, userId, client, {
      repositoryId,
      type: "security_review",
      limits: SECURITY_REVIEW_LIMITS,
    });
  }

  private async createExplanation(
    tx: Prisma.TransactionClient,
    findingId: string,
    userId: string,
    client: ClientInfo,
  ): Promise<{ run: Run; jobId: string }> {
    const finding = await tx.finding.findUniqueOrThrow({
      where: { id: findingId },
      select: { repositoryId: true, run: { select: { commitSha: true } } },
    });
    await this.usableRepository(tx, finding.repositoryId);
    if (finding.run.commitSha === null) {
      throw new ConflictException("The reviewed commit isn't known");
    }
    const explaining = { findingId, type: "explain_finding", ...ACTIVE } as const;
    if ((await tx.run.count({ where: explaining })) > 0) {
      throw new ConflictException({
        statusCode: 409,
        error: "Conflict",
        message: "This finding already has an explanation queued or running",
        code: EXPLANATION_ALREADY_ACTIVE,
      });
    }
    return this.createRun(tx, userId, client, {
      repositoryId: finding.repositoryId,
      type: "explain_finding",
      limits: EXPLAIN_LIMITS,
      findingId,
      commitSha: finding.run.commitSha,
    });
  }

  private async createFixPlan(
    tx: Prisma.TransactionClient,
    findingId: string,
    userId: string,
    client: ClientInfo,
  ): Promise<{ run: Run; jobId: string }> {
    const finding = await tx.finding.findUniqueOrThrow({
      where: { id: findingId },
      select: { repositoryId: true, status: true, run: { select: { commitSha: true } } },
    });
    await this.usableRepository(tx, finding.repositoryId);
    if (finding.status !== "open") {
      throw conflictWithCode("Only an open finding can be fixed", FINDING_NOT_OPEN);
    }
    if (finding.run.commitSha === null) {
      throw new ConflictException("The reviewed commit isn't known");
    }
    const fixing: Prisma.RunWhereInput = {
      findingId,
      type: { in: ["plan_fix", "implement_fix"] },
      ...ACTIVE,
    };
    const waiting = await tx.fixPlan.count({ where: { findingId, status: "awaiting_approval" } });
    if (waiting > 0 || (await tx.run.count({ where: fixing })) > 0) {
      throw conflictWithCode("This finding already has a fix in progress", FIX_ALREADY_ACTIVE);
    }
    // Two clicks at once: only one finds the finding open.
    const moved = await tx.finding.updateMany({
      where: { id: findingId, status: "open" },
      data: { status: "fixing" },
    });
    if (moved.count !== 1) {
      throw conflictWithCode("Only an open finding can be fixed", FINDING_NOT_OPEN);
    }
    const created = await this.createRun(tx, userId, client, {
      repositoryId: finding.repositoryId,
      type: "plan_fix",
      limits: PLAN_FIX_LIMITS,
      findingId,
      commitSha: finding.run.commitSha,
    });
    await this.audit.record(
      {
        actor: { type: "user", id: userId },
        action: "finding.status_changed",
        target: { type: "finding", id: findingId },
        metadata: { from: "open", to: "fixing", runId: created.run.id },
        ...client,
      },
      tx,
    );
    return created;
  }

  private async usableRepository(tx: Prisma.TransactionClient, id: string): Promise<void> {
    const repository = await tx.repository.findUnique({
      where: { id },
      select: { disabledAt: true },
    });
    if (!repository) throw new NotFoundException("Repository not found");
    if (repository.disabledAt !== null) throw new ConflictException("The repository is disabled");
  }

  /** Runs under the locks on the user and the repository, so the counts can't be raced. */
  private async createRun(
    tx: Prisma.TransactionClient,
    userId: string,
    client: ClientInfo,
    input: {
      repositoryId: string;
      type: RunType;
      limits: JobLimits;
      findingId?: string;
      commitSha?: string;
    },
  ): Promise<{ run: Run; jobId: string }> {
    const { limits, type, repositoryId, findingId } = input;
    const active = await tx.run.count({ where: { startedById: userId, ...ACTIVE } });
    if (active >= MAX_ACTIVE_REVIEWS_PER_USER) {
      throw limitReached(`You already have ${active} runs queued or running`);
    }
    const recent = await tx.run.count({
      where: { startedById: userId, createdAt: { gt: new Date(Date.now() - 3600_000) } },
    });
    if (recent >= MAX_REVIEWS_PER_USER_PER_HOUR) {
      throw limitReached(`You can start ${MAX_REVIEWS_PER_USER_PER_HOUR} runs an hour`);
    }
    const spent = await spentToday(tx, repositoryId, new Date());
    const cap = limits.maxCostUsd;
    const { perRepositoryUsd, totalUsd } = this.budgets;
    if (spent.repository + cap > perRepositoryUsd) {
      throw limitReached(
        `This repository's daily budget of $${perRepositoryUsd} is used up until midnight UTC`,
      );
    }
    if (spent.total + cap > totalUsd) {
      throw limitReached(
        `Today's budget of $${totalUsd} for all repositories is used up until midnight UTC`,
      );
    }
    const { id: runId } = await tx.run.create({
      data: {
        repositoryId,
        startedById: userId,
        type,
        findingId,
        commitSha: input.commitSha,
        // The pipeline has no stage of its own for an explanation.
        stage: type === "plan_fix" ? "plan" : "security_review",
      },
      select: { id: true },
    });
    const { id: jobId } = await tx.job.create({
      data: { runId, type, ...limits },
      select: { id: true },
    });
    await this.audit.record(
      {
        actor: { type: "user", id: userId },
        action: "run.requested",
        target: { type: "run", id: runId },
        metadata: { repositoryId, type, jobId, ...(findingId ? { findingId } : {}) },
        ...client,
      },
      tx,
    );
    const row = await tx.run.findUniqueOrThrow({ where: { id: runId }, select: RUN_SELECT });
    return { run: toRun(row), jobId };
  }
}

function conflictWithCode(message: string, code: string): ConflictException {
  return new ConflictException({ statusCode: 409, error: "Conflict", message, code });
}
