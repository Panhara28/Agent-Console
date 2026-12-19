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
  type FindingListQuery,
  type FindingPage,
  FindingPageSchema,
  REVIEW_ALREADY_ACTIVE,
  REVIEW_LIMIT_REACHED,
  type Run,
  type RunListQuery,
  type RunPage,
  RunPageSchema,
  RunSchema,
} from "@agent-console/shared";
import { isOperatorRole } from "../access/access.decorators";
import { AuditService } from "../audit/audit.service";
import type { ClientInfo } from "../common/http";
import { APP_CONFIG } from "../config/config.module";
import type { AppConfig } from "../config/env";
import type { Prisma } from "../generated/prisma/client";
import { GitHubAppClient } from "../github/github-app.client";
import { type IdempotentResponse, IdempotencyService } from "../idempotency/idempotency.service";
import { JobDispatcher } from "../jobs/job-dispatcher.service";
import {
  type DailyBudgets,
  MAX_ACTIVE_REVIEWS_PER_USER,
  MAX_REVIEWS_PER_USER_PER_HOUR,
  SECURITY_REVIEW_LIMITS,
} from "../jobs/job-policy";
import { DAILY_BUDGETS, spentToday } from "../jobs/budgets";
import { PrismaService } from "../prisma/prisma.service";
import { lockUser } from "../users/admin-lock";

/** Exactly the Run fields. A job's raw result and lease are never selected here. */
const RUN_SELECT = {
  id: true,
  repositoryId: true,
  startedById: true,
  type: true,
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
    if (this.config.WORKER_API_TOKEN === undefined || !this.github.configured) {
      throw new ServiceUnavailableException("Agent jobs are off");
    }
    let jobId: string | undefined;
    const response = await this.idempotency.run<Run>(
      {
        userId,
        method: "POST",
        route: "/repositories/:id/security-reviews",
        key,
        params: { id: repositoryId },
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
          const created = await this.create(tx, repositoryId, userId, client);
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
    const rows = await this.prisma.finding.findMany({
      where: {
        runId,
        ...(query.cursor ? { id: { gt: query.cursor } } : {}),
        ...(query.severity ? { severity: query.severity } : {}),
        ...(query.status ? { status: query.status } : {}),
      },
      orderBy: { id: "asc" },
      take: query.limit + 1,
      select: {
        id: true,
        runId: true,
        severity: true,
        category: true,
        file: true,
        line: true,
        title: true,
        exploitScenario: true,
        fix: true,
        status: true,
        createdAt: true,
      },
    });
    const page = rows.slice(0, query.limit);
    return FindingPageSchema.parse({
      items: page.map((row) => ({ ...row, createdAt: row.createdAt.toISOString() })),
      nextCursor: rows.length > query.limit ? (page.at(-1)?.id ?? null) : null,
    });
  }

  /** Runs under the locks on the user and the repository, so the counts can't be raced. */
  private async create(
    tx: Prisma.TransactionClient,
    repositoryId: string,
    userId: string,
    client: ClientInfo,
  ): Promise<{ run: Run; jobId: string }> {
    const repository = await tx.repository.findUnique({
      where: { id: repositoryId },
      select: { disabledAt: true },
    });
    if (!repository) throw new NotFoundException("Repository not found");
    if (repository.disabledAt !== null) throw new ConflictException("The repository is disabled");
    if ((await tx.run.count({ where: { repositoryId, ...ACTIVE } })) > 0) {
      throw new ConflictException({
        statusCode: 409,
        error: "Conflict",
        message: "This repository already has a review queued or running",
        code: REVIEW_ALREADY_ACTIVE,
      });
    }
    const active = await tx.run.count({ where: { startedById: userId, ...ACTIVE } });
    if (active >= MAX_ACTIVE_REVIEWS_PER_USER) {
      throw limitReached(`You already have ${active} reviews queued or running`);
    }
    const recent = await tx.run.count({
      where: { startedById: userId, createdAt: { gt: new Date(Date.now() - 3600_000) } },
    });
    if (recent >= MAX_REVIEWS_PER_USER_PER_HOUR) {
      throw limitReached(`You can start ${MAX_REVIEWS_PER_USER_PER_HOUR} reviews an hour`);
    }
    const spent = await spentToday(tx, repositoryId, new Date());
    const cap = SECURITY_REVIEW_LIMITS.maxCostUsd;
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
        type: "security_review",
        stage: "security_review",
      },
      select: { id: true },
    });
    const { id: jobId } = await tx.job.create({
      data: { runId, type: "security_review", ...SECURITY_REVIEW_LIMITS },
      select: { id: true },
    });
    await this.audit.record(
      {
        actor: { type: "user", id: userId },
        action: "run.requested",
        target: { type: "run", id: runId },
        metadata: { repositoryId, type: "security_review", jobId },
        ...client,
      },
      tx,
    );
    const row = await tx.run.findUniqueOrThrow({ where: { id: runId }, select: RUN_SELECT });
    return { run: toRun(row), jobId };
  }
}
