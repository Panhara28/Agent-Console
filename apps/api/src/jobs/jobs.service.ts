import { randomUUID } from "node:crypto";
import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from "@nestjs/common";
import {
  type AgentFinding,
  AgentFindingSchema,
  type ChangeSetRequest,
  type ChangeSetResponse,
  type ExplanationResult,
  type FixPlanResult,
  type FailureReason,
  type JobConflictCode,
  type JobEvent,
  type JobEventsRequest,
  type JobEventsResponse,
  type JobUsage,
  MAX_FINDINGS_PER_JOB,
  RoleSchema,
  type RunStage,
  type RunType,
  type SourceTokenResponse,
  type StartJobResponse,
} from "@agent-console/shared";
import { isOperatorRole } from "../access/access.decorators";
import { AuditService } from "../audit/audit.service";
import type { ClientInfo } from "../common/http";
import { retryOnWriteConflict } from "../common/write-conflict";
import { Prisma } from "../generated/prisma/client";
import { GitHubAppClient, GitHubError, type SourceToken } from "../github/github-app.client";
import { PrismaService } from "../prisma/prisma.service";
import { fingerprintFindings } from "./fingerprint";
import { leaseEnd } from "./job-policy";
import { FixPublisher } from "./fix-publisher";
import { RunChanges } from "./run-changes.service";

type Tx = Prisma.TransactionClient;

const CONFLICT_MESSAGES: Record<JobConflictCode, string> = {
  job_not_startable: "The job can't be started",
  job_lease_lost: "This lease no longer runs the job",
  job_events_gap: "Earlier events are missing",
  source_token_already_issued: "The job's source token was already issued",
  source_unavailable: "The repository's source isn't available",
  not_approved: "The plan isn't approved for this run",
  change_set_already_received: "A different change set was already received",
};

function conflict(code: JobConflictCode): ConflictException {
  return new ConflictException({
    statusCode: 409,
    error: "Conflict",
    message: CONFLICT_MESSAGES[code],
    code,
  });
}

/** The stages a run of each type may report. */
const ALLOWED_STAGES: Record<RunType, readonly RunStage[]> = {
  security_review: ["security_review"],
  explain_finding: ["security_review"],
  plan_fix: ["plan"],
  // `pull_request` is set by the API alone, when it has opened the pull request.
  implement_fix: ["code"],
};

const JOB_SELECT = {
  id: true,
  runId: true,
  type: true,
  status: true,
  leaseId: true,
  leaseExpiresAt: true,
  startedAt: true,
  createdAt: true,
  sourceTokenIssuedAt: true,
  lastSeq: true,
  maxTurns: true,
  maxCostUsd: true,
  timeLimitSeconds: true,
  run: {
    select: {
      commitSha: true,
      findingId: true,
      finding: {
        select: {
          severity: true,
          category: true,
          file: true,
          line: true,
          title: true,
          exploitScenario: true,
          fix: true,
        },
      },
      repository: {
        select: {
          id: true,
          githubRepoId: true,
          installationId: true,
          owner: true,
          name: true,
          disabledAt: true,
        },
      },
    },
  },
} satisfies Prisma.JobSelect;
type LockedJob = Prisma.JobGetPayload<{ select: typeof JOB_SELECT }>;

/** Why a queued job may not start: its user. */
type Refusal = "user_disabled" | "user_role_lost";

const NO_USAGE: JobUsage = { turns: 0, inputTokens: 0, outputTokens: 0, costUsd: 0 };

type Outcome =
  | {
      status: "succeeded";
      usage: JobUsage;
      explanation?: ExplanationResult;
      plan?: FixPlanResult;
    }
  | { status: "failed"; reason: FailureReason; usage?: JobUsage; rawResult?: string };

/**
 * Every change of a job's state. All of them lock the repository, then the job, so a disabled
 * repository can't start or continue a job, and two workers can't both hold one. Starting or
 * cancelling a queued job locks the user who requested it first: it can't begin if they were
 * disabled or lost the role.
 */
@Injectable()
export class JobsService {
  private readonly logger = new Logger("Jobs");

  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly github: GitHubAppClient,
    private readonly changes: RunChanges,
    private readonly publisher: FixPublisher,
  ) {}

  /** Moves a queued job to running and gives the caller its lease. Only one start can succeed. */
  async start(jobId: string, client: ClientInfo, now = new Date()): Promise<StartJobResponse> {
    const started = await this.withJob(
      jobId,
      async (tx, job, refusal) => {
        if (job.status !== "queued") return null;
        if (refusal !== null) {
          await this.finish(tx, job, { status: "failed", reason: refusal }, now);
          return null;
        }
        if (job.run.repository.disabledAt !== null) {
          await this.finish(tx, job, { status: "failed", reason: "repository_disabled" }, now);
          return null;
        }
        const leaseId = randomUUID();
        const leaseExpiresAt = leaseEnd(now, now, job.timeLimitSeconds);
        await tx.job.update({
          where: { id: job.id },
          data: { status: "running", leaseId, leaseExpiresAt, startedAt: now },
          select: { id: true },
        });
        await tx.run.update({
          where: { id: job.runId },
          data: { status: "running", startedAt: now },
          select: { id: true },
        });
        await this.audit.record(
          {
            actor: { type: "agent", id: job.id },
            action: "job.started",
            target: { type: "run", id: job.runId },
            ...client,
          },
          tx,
        );
        return {
          jobId: job.id,
          runId: job.runId,
          type: job.type,
          leaseId,
          leaseExpiresAt: leaseExpiresAt.toISOString(),
          limits: {
            maxTurns: job.maxTurns,
            maxCostUsd: job.maxCostUsd.toNumber(),
            timeLimitSeconds: job.timeLimitSeconds,
          },
          ...(job.run.finding ? { finding: job.run.finding } : {}),
        };
      },
      true,
    );
    if (!started) throw conflict("job_not_startable");
    return started;
  }

  /**
   * A GitHub token that reads this one repository, and the commit to review. The job's only
   * chance is used up before GitHub is asked, so a job can never get two tokens.
   */
  async issueSourceToken(
    jobId: string,
    leaseId: string,
    client: ClientInfo,
  ): Promise<SourceTokenResponse> {
    const claimed = await this.withJob(jobId, async (tx, job) => {
      const now = new Date();
      const problem = await this.leaseProblem(tx, job, leaseId, now);
      if (problem) return problem;
      if (job.sourceTokenIssuedAt !== null) return "source_token_already_issued" as const;
      await tx.job.update({
        where: { id: job.id },
        data: { sourceTokenIssuedAt: now },
        select: { id: true },
      });
      // An explanation or a fix reads what was reviewed, not what the branch holds now.
      const pinned = job.type !== "security_review";
      const commitSha = pinned ? job.run.commitSha : null;
      // Never fall back to the branch head; the run is created with its commit.
      if (pinned && !commitSha) return "source_unavailable" as const;
      return { repository: job.run.repository, commitSha };
    });
    if (typeof claimed === "string") throw conflict(claimed);

    const source = await this.mint(claimed.repository, claimed.commitSha);
    try {
      // The job may have ended, or the repository may have been disabled, during the GitHub calls.
      const problem = await this.withJob(jobId, async (tx, job) => {
        const lost = await this.leaseProblem(tx, job, leaseId, new Date());
        if (lost) return lost;
        await tx.run.update({
          where: { id: job.runId },
          data: { commitSha: source.commitSha },
          select: { id: true },
        });
        await this.audit.record(
          {
            actor: { type: "agent", id: job.id },
            action: "job.source_token_issued",
            target: { type: "repository", id: job.run.repository.id },
            metadata: {
              runId: job.runId,
              commitSha: source.commitSha,
              permission: "contents:read",
            },
            ...client,
          },
          tx,
        );
        return null;
      });
      if (problem) throw conflict(problem);
    } catch (err) {
      await this.github.revokeToken(source.token);
      throw err;
    }
    return {
      token: source.token,
      expiresAt: source.expiresAt,
      owner: source.owner,
      name: source.name,
      commitSha: source.commitSha,
    };
  }

  /**
   * Keeps what an implement_fix job built until it is published. Only for a run that an approver
   * approved: the plan, the approval and the run are checked here in the database, whatever the
   * worker believes. The same change set sent again is accepted; a different one is not.
   */
  async recordChangeSet(
    jobId: string,
    { leaseId, changeSet }: ChangeSetRequest,
    client: ClientInfo,
  ): Promise<ChangeSetResponse> {
    const outcome = await this.withJob(jobId, async (tx, job) => {
      const problem = await this.leaseProblem(tx, job, leaseId, new Date());
      if (problem) return problem;
      if (job.type !== "implement_fix") {
        throw new BadRequestException("This run takes no change set");
      }
      const plan = await tx.fixPlan.findFirst({
        where: { implementRunId: job.runId, status: "approved" },
        select: { runId: true },
      });
      const approval = plan
        ? await tx.approval.findUnique({
            where: { runId_stage: { runId: plan.runId, stage: "plan" } },
            select: { decision: true },
          })
        : null;
      const baseSha = job.run.commitSha;
      if (approval?.decision !== "approved" || baseSha === null) return "not_approved" as const;

      const content = JSON.stringify(changeSet.files);
      const stored = await tx.fixChange.findUnique({
        where: { runId: job.runId },
        select: { content: true, summary: true },
      });
      if (stored) {
        return stored.content === content && stored.summary === changeSet.summary
          ? ({ files: changeSet.files.length } satisfies ChangeSetResponse)
          : ("change_set_already_received" as const);
      }
      await tx.fixChange.create({
        data: {
          runId: job.runId,
          jobId: job.id,
          baseSha,
          branch: `agent-console/fix-${job.runId}`,
          summary: changeSet.summary,
          // What a person may be shown without the text of the files.
          files: changeSet.files.map(({ path, action, mode, content: text }) => ({
            path,
            action,
            mode,
            bytes: text === undefined ? 0 : Buffer.byteLength(text, "utf8"),
          })),
          content,
        },
        select: { id: true },
      });
      await this.audit.record(
        {
          actor: { type: "agent", id: job.id },
          action: "fix.change_received",
          target: { type: "run", id: job.runId },
          metadata: { jobId: job.id, files: changeSet.files.length },
          ...client,
        },
        tx,
      );
      return { files: changeSet.files.length } satisfies ChangeSetResponse;
    });
    if (typeof outcome === "string") throw conflict(outcome);
    return outcome;
  }

  /** Stores new events once, in order, and renews the lease. Findings count only on success. */
  async recordEvents(
    jobId: string,
    { leaseId, events }: JobEventsRequest,
    client: ClientInfo,
    now = new Date(),
  ): Promise<JobEventsResponse> {
    const result = await this.withJob(
      jobId,
      async (tx, job): Promise<JobEventsResponse | JobConflictCode> => {
        const fresh = events.filter((event) => event.seq > job.lastSeq);
        // The worker repeats its last report when it didn't get our answer.
        if (
          job.leaseId === leaseId &&
          (job.status === "succeeded" || job.status === "failed") &&
          events.length > 0 &&
          fresh.length === 0
        ) {
          return { lastSeq: job.lastSeq, leaseExpiresAt: null };
        }
        const problem = await this.leaseProblem(tx, job, leaseId, now);
        if (problem) return problem;
        if (fresh[0] && fresh[0].seq !== job.lastSeq + 1) return "job_events_gap";

        const lastSeq = fresh.at(-1)?.seq ?? job.lastSeq;
        await this.store(tx, job, fresh);
        const last = fresh.at(-1);
        if (last?.type === "job_finished") {
          const { payload } = last;
          await tx.job.update({ where: { id: job.id }, data: { lastSeq }, select: { id: true } });
          await this.finish(
            tx,
            job,
            payload.outcome === "succeeded"
              ? {
                  status: "succeeded",
                  usage: payload.usage,
                  explanation: payload.explanation,
                  plan: payload.plan,
                }
              : {
                  status: "failed",
                  reason: payload.reason,
                  usage: payload.usage,
                  rawResult: payload.rawResult,
                },
            now,
            client,
          );
          return { lastSeq, leaseExpiresAt: null };
        }
        const leaseExpiresAt = leaseEnd(now, job.startedAt ?? now, job.timeLimitSeconds);
        await tx.job.update({
          where: { id: job.id },
          data: { lastSeq, leaseExpiresAt },
          select: { id: true },
        });
        return { lastSeq, leaseExpiresAt: leaseExpiresAt.toISOString() };
      },
    );
    if (typeof result === "string") throw conflict(result);
    // A change that was approved is published once its job has succeeded. The publisher checks
    // everything again, and does nothing for a job that has no change.
    const last = events.at(-1);
    if (last?.type === "job_finished" && last.payload.outcome === "succeeded") {
      const job = await this.prisma.job.findUnique({
        where: { id: jobId },
        select: { runId: true, type: true },
      });
      if (job?.type === "implement_fix") this.publisher.schedule(job.runId);
    }
    return result;
  }

  /**
   * Fails the queued reviews of a user who may no longer start them. Call it after the user was
   * disabled or changed role: `start` checks the user too, so a review missed here still can't
   * begin. Never rejects.
   */
  async cancelQueuedOf(userId: string, now = new Date()): Promise<void> {
    // The class name only: database errors can quote values.
    const nameOf = (err: unknown) => (err instanceof Error ? err.name : "unknown");
    let queued: { id: string }[];
    try {
      queued = await this.prisma.job.findMany({
        where: { status: "queued", run: { startedById: userId } },
        select: { id: true },
      });
    } catch (err) {
      this.logger.error(`Finding the queued reviews of user ${userId} failed (${nameOf(err)})`);
      return;
    }
    for (const { id } of queued) {
      try {
        await this.cancelIfRefused(id, now);
      } catch (err) {
        // One busy job must not keep the others.
        this.logger.error(`Cancelling job ${id} failed (${nameOf(err)})`);
      }
    }
  }

  /** Looks at the user again under the lock: they may have been enabled or promoted meanwhile. */
  async cancelIfRefused(jobId: string, now: Date): Promise<void> {
    await this.withJob(
      jobId,
      async (tx, job, refusal) => {
        if (job.status !== "queued" || refusal === null) return;
        await this.finish(tx, job, { status: "failed", reason: refusal }, now);
      },
      true,
    );
  }

  /** Ends a job that isn't the worker's to end, if `isDue` still holds under its lock. */
  async failIfDue(
    jobId: string,
    reason: "lease_expired" | "not_started",
    isDue: (job: Pick<LockedJob, "status" | "leaseExpiresAt" | "createdAt">) => boolean,
    now: Date,
  ): Promise<boolean> {
    return this.withJob(jobId, async (tx, job) => {
      if (!isDue(job)) return false;
      await this.finish(tx, job, { status: "failed", reason }, now);
      return true;
    });
  }

  /**
   * Runs a change under the job's locks: the repository, then the job. With `lockRequester`, the
   * user who requested it comes first. Nothing may read before them: InnoDB fixes what a
   * transaction sees at its first plain read, so an earlier one (even a subquery of the locking
   * statement) could show a job as queued after another worker started it.
   */
  private async withJob<T>(
    jobId: string,
    run: (tx: Tx, job: LockedJob, refusal: Refusal | null) => Promise<T>,
    /** For a job that hasn't started. Otherwise the user's row stays free, and `refusal` is null. */
    lockRequester = false,
  ): Promise<T> {
    // Outside the transaction, and safe there: a job never moves to another user or repository.
    const found = await this.prisma.job.findUnique({
      where: { id: jobId },
      select: { runId: true, run: { select: { repositoryId: true, startedById: true } } },
    });
    if (!found) throw new NotFoundException("Job not found");
    const result = await retryOnWriteConflict(() =>
      this.prisma.$transaction(async (tx) => {
        const refusal = lockRequester ? await this.refusalFor(tx, found.run.startedById) : null;
        await tx.$queryRaw`
          SELECT id FROM \`Repository\` WHERE id = ${found.run.repositoryId} FOR SHARE`;
        await tx.$queryRaw`SELECT id FROM \`Job\` WHERE id = ${jobId} FOR UPDATE`;
        return run(
          tx,
          await tx.job.findUniqueOrThrow({ where: { id: jobId }, select: JOB_SELECT }),
          refusal,
        );
      }),
    );
    // Every change of a job comes through here, so live streams hear about all of them.
    this.changes.notify(found.runId);
    return result;
  }

  /** Why this user's reviews may not start now, or null. Keeps the user as they are until commit. */
  private async refusalFor(tx: Tx, userId: string): Promise<Refusal | null> {
    const [user] = await tx.$queryRaw<{ role: string; disabledAt: Date | null }[]>`
      SELECT role, disabledAt FROM \`User\` WHERE id = ${userId} FOR SHARE`;
    if (!user || user.disabledAt !== null) return "user_disabled";
    return isOperatorRole(RoleSchema.parse(user.role)) ? null : "user_role_lost";
  }

  /**
   * Null when this lease runs the job. A repository disabled meanwhile ends the job here, so
   * callers return the code (which commits that) and throw only after the transaction.
   */
  private async leaseProblem(
    tx: Tx,
    job: LockedJob,
    leaseId: string,
    now: Date,
  ): Promise<"job_lease_lost" | null> {
    const holds =
      job.status === "running" &&
      job.leaseId === leaseId &&
      job.leaseExpiresAt !== null &&
      job.leaseExpiresAt > now;
    if (!holds) return "job_lease_lost";
    if (job.run.repository.disabledAt !== null) {
      await this.finish(tx, job, { status: "failed", reason: "repository_disabled" }, now);
      return "job_lease_lost";
    }
    return null;
  }

  private async store(tx: Tx, job: LockedJob, events: readonly JobEvent[]): Promise<void> {
    if (events.length === 0) return;
    for (const event of events) {
      if (event.type === "finding" && job.type !== "security_review") {
        throw new BadRequestException("This run reports no findings");
      }
      if (event.type !== "stage_changed") continue;
      if (!ALLOWED_STAGES[job.type].includes(event.payload.stage)) {
        throw new BadRequestException("This run doesn't have that stage");
      }
    }
    await tx.jobEvent.createMany({
      data: events.map((event) => ({
        runId: job.runId,
        jobId: job.id,
        seq: event.seq,
        type: event.type,
        payload: publicPayload(event),
      })),
    });
    const stage = events.findLast((event) => event.type === "stage_changed")?.payload.stage;
    if (stage) {
      await tx.run.update({ where: { id: job.runId }, data: { stage }, select: { id: true } });
    }
  }

  /** The only place a job ends. The caller holds its lock and has checked that it hasn't ended. */
  private async finish(
    tx: Tx,
    job: LockedJob,
    reported: Outcome,
    now: Date,
    /** Set when the worker reported the end; otherwise the API itself ended the job. */
    client?: ClientInfo,
  ): Promise<void> {
    let outcome = reported;
    let saved = 0;
    if (outcome.status === "succeeded" && job.type === "explain_finding") {
      const { findingId } = job.run;
      if (!findingId || !outcome.explanation) {
        outcome = { status: "failed", reason: "invalid_output", usage: outcome.usage };
      } else {
        await tx.findingExplanation.create({
          data: { findingId, runId: job.runId, ...outcome.explanation },
          select: { id: true },
        });
      }
    } else if (outcome.status === "succeeded" && job.type === "plan_fix") {
      const { findingId } = job.run;
      if (!findingId || !outcome.plan) {
        outcome = { status: "failed", reason: "invalid_output", usage: outcome.usage };
      } else {
        await tx.fixPlan.create({
          data: { findingId, runId: job.runId, ...outcome.plan },
          select: { id: true },
        });
      }
    } else if (outcome.status === "succeeded" && job.type === "implement_fix") {
      // A success without a stored change set has nothing to publish.
      const stored = await tx.fixChange.count({ where: { runId: job.runId, jobId: job.id } });
      if (stored !== 1) {
        outcome = { status: "failed", reason: "invalid_output", usage: outcome.usage };
      }
    } else if (outcome.status === "succeeded") {
      const findings = await this.reportedFindings(tx, job.id);
      if (findings === null) {
        outcome = { status: "failed", reason: "invalid_output", usage: outcome.usage };
      } else {
        saved = await this.saveFindings(tx, job, findings);
      }
    }
    // What a failed fix built is never published, so its text isn't kept.
    if (outcome.status === "failed" && job.type === "implement_fix") {
      await tx.fixChange.updateMany({ where: { runId: job.runId }, data: { content: null } });
    }
    // A plan or a fix that didn't come about gives the finding back.
    if (outcome.status === "failed" && (job.type === "plan_fix" || job.type === "implement_fix")) {
      await this.reopenFinding(tx, job, outcome.reason);
    }
    const usage = outcome.usage ?? NO_USAGE;
    const failureReason = outcome.status === "failed" ? outcome.reason : null;
    await tx.job.update({
      where: { id: job.id },
      data: {
        ...usage,
        status: outcome.status,
        failureReason,
        rawResult: outcome.status === "failed" ? (outcome.rawResult ?? null) : null,
        leaseExpiresAt: null,
        finishedAt: now,
      },
      select: { id: true },
    });
    await tx.run.update({
      where: { id: job.runId },
      data: { status: outcome.status, costUsd: usage.costUsd, finishedAt: now },
      select: { id: true },
    });
    await this.audit.record(
      {
        actor: client ? { type: "agent", id: job.id } : { type: "system", id: "jobs" },
        action: "job.finished",
        target: { type: "run", id: job.runId },
        metadata: {
          jobId: job.id,
          status: outcome.status,
          ...(failureReason ? { reason: failureReason } : {}),
          findings: saved,
          costUsd: usage.costUsd,
        },
        ...client,
      },
      tx,
    );
  }

  /** `fixing` back to `open`. Conditional, so a finding that moved on is left as it is. */
  private async reopenFinding(tx: Tx, job: LockedJob, reason: FailureReason): Promise<void> {
    const { findingId } = job.run;
    if (!findingId) return;
    const moved = await tx.finding.updateMany({
      where: { id: findingId, status: "fixing" },
      data: { status: "open" },
    });
    if (moved.count !== 1) return;
    await this.audit.record(
      {
        actor: { type: "system", id: "jobs" },
        action: "finding.status_changed",
        target: { type: "finding", id: findingId },
        metadata: { from: "fixing", to: "open", runId: job.runId, reason },
      },
      tx,
    );
  }

  /** Null when there are more than a job may report. */
  private async reportedFindings(tx: Tx, jobId: string): Promise<AgentFinding[] | null> {
    const rows = await tx.jobEvent.findMany({
      where: { jobId, type: "finding" },
      orderBy: { seq: "asc" },
      take: MAX_FINDINGS_PER_JOB + 1,
      select: { payload: true },
    });
    if (rows.length > MAX_FINDINGS_PER_JOB) return null;
    return rows.map((row) => AgentFindingSchema.parse(row.payload));
  }

  private async saveFindings(
    tx: Tx,
    job: LockedJob,
    findings: readonly AgentFinding[],
  ): Promise<number> {
    const rows = fingerprintFindings(findings).map(({ finding, fingerprint }) => ({
      ...finding,
      fingerprint,
      repositoryId: job.run.repository.id,
      runId: job.runId,
      jobId: job.id,
    }));
    if (rows.length > 0) await tx.finding.createMany({ data: rows });
    return rows.length;
  }

  private async mint(
    repository: LockedJob["run"]["repository"],
    commitSha: string | null,
  ): Promise<SourceToken> {
    try {
      return await this.github.createSourceToken({
        installationId: Number(repository.installationId),
        repositoryId: Number(repository.githubRepoId),
        owner: repository.owner,
        name: repository.name,
        ...(commitSha ? { commitSha } : {}),
      });
    } catch (err) {
      if (!(err instanceof GitHubError)) throw err;
      this.logger.error(`Issuing a source token failed. ${err.message}`);
      throw conflict("source_unavailable");
    }
  }
}

/** What goes into JobEvent, and later to browsers. The raw answer stays on the Job row only. */
function publicPayload(event: JobEvent): Prisma.InputJsonObject {
  if (event.type !== "job_finished") return event.payload;
  const { payload } = event;
  // The explanation, the plan and the raw answer are stored in their own places.
  if (payload.outcome === "succeeded") return { outcome: payload.outcome, usage: payload.usage };
  const { outcome, reason, usage } = payload;
  return { outcome, reason, usage };
}
