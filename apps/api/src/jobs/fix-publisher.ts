import { Injectable, Logger } from "@nestjs/common";
import { ChangeFilesSchema } from "@agent-console/shared";
import { AuditService } from "../audit/audit.service";
import { retryOnWriteConflict } from "../common/write-conflict";
import type { FixPublishError } from "../generated/prisma/client";
import { GitHubAppClient, GitHubError } from "../github/github-app.client";
import type { PublishInput } from "../github/publish";
import { PrismaService } from "../prisma/prisma.service";
import { reopenFinding } from "./reopen-finding";
import { settleFinding } from "./settle-fix";
import { RunChanges } from "./run-changes.service";

/** A change nobody claimed in this time (the API stopped before it started) is published by the sweeper. */
export const UNCLAIMED_AFTER_MS = 2 * 60_000;
/** A publish that claimed a change and never ended is failed, so its finding is free again. */
export const STUCK_AFTER_MS = 15 * 60_000;
const PER_SWEEP = 20;

interface Prepared {
  runId: string;
  findingId: string;
  content: string;
  baseSha: string;
  branch: string;
  repositoryId: string;
  githubRepoId: number;
  installationId: number;
  owner: string;
  name: string;
}

/**
 * Publishes an approved change: after the implement job succeeded, and only when the database still
 * says that a person approved this plan for this run. Everything GitHub sees is composed here from
 * ids and fixed words; nothing the agent or the plan wrote goes into a title, a message or a body.
 * Never throws: a failure ends the run as `publish_failed`, gives the finding back and is audited.
 */
@Injectable()
export class FixPublisher {
  private readonly logger = new Logger("FixPublisher");
  private readonly pending = new Set<Promise<void>>();
  /** One publish at a time per repository: concurrent calls would share one write token. */
  private readonly chains = new Map<string, Promise<void>>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly github: GitHubAppClient,
    private readonly changes: RunChanges,
  ) {}

  /** Starts publishing in the background. Safe to call for any run: one without a change does nothing. */
  schedule(runId: string): void {
    const task = this.enqueue(runId).finally(() => this.pending.delete(task));
    this.pending.add(task);
  }

  /** Resolves when everything scheduled so far is done. For shutdown and tests. */
  async idle(): Promise<void> {
    while (this.pending.size > 0) await Promise.allSettled([...this.pending]);
  }

  private async enqueue(runId: string): Promise<void> {
    const run = await this.prisma.run
      .findUnique({ where: { id: runId }, select: { repositoryId: true } })
      .catch(() => null);
    if (!run) return;
    const previous = this.chains.get(run.repositoryId) ?? Promise.resolve();
    const next = previous.then(() => this.publish(runId));
    this.chains.set(run.repositoryId, next);
    try {
      await next;
    } finally {
      if (this.chains.get(run.repositoryId) === next) this.chains.delete(run.repositoryId);
    }
  }

  /** The sweeper: changes that were never started, and publishes that never ended. */
  async recover(now: Date): Promise<void> {
    const unclaimed = await this.prisma.fixChange.findMany({
      where: {
        publishedAt: null,
        publishError: null,
        content: { not: null },
        createdAt: { lte: new Date(now.getTime() - UNCLAIMED_AFTER_MS) },
        run: { status: "succeeded" },
      },
      orderBy: { id: "asc" },
      take: PER_SWEEP,
      select: { runId: true },
    });
    for (const { runId } of unclaimed) this.schedule(runId);
    const stuck = await this.prisma.fixChange.findMany({
      where: {
        publishedAt: { lte: new Date(now.getTime() - STUCK_AFTER_MS) },
        publishError: null,
        pullRequestNumber: null,
      },
      orderBy: { id: "asc" },
      take: PER_SWEEP,
      select: { runId: true, run: { select: { repositoryId: true } } },
    });
    for (const { runId, run } of stuck) {
      // This process may still be sending it.
      if (this.chains.has(run.repositoryId)) continue;
      await this.fail(runId, "github_refused");
    }
  }

  private async publish(runId: string): Promise<void> {
    try {
      const prepared = await this.claim(runId);
      if (!prepared) return;
      await this.send(prepared);
    } catch (err) {
      // The class name only: errors can quote what GitHub or the database said.
      this.logger.error(`Publishing run ${runId} failed (${nameOf(err)})`);
      await this.fail(runId, "github_refused").catch(() => undefined);
    }
  }

  /** Checks everything again in the database, under the repository's lock, and claims the change. */
  private async claim(runId: string): Promise<Prepared | null> {
    const found = await this.prisma.run.findUnique({
      where: { id: runId },
      select: { repositoryId: true },
    });
    if (!found) return null;
    const outcome = await retryOnWriteConflict(() =>
      this.prisma.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT id FROM \`Repository\` WHERE id = ${found.repositoryId} FOR UPDATE`;
        const change = await tx.fixChange.findUnique({
          where: { runId },
          select: {
            id: true,
            jobId: true,
            baseSha: true,
            branch: true,
            content: true,
            publishedAt: true,
            publishError: true,
            run: {
              select: {
                type: true,
                status: true,
                commitSha: true,
                findingId: true,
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
                finding: { select: { status: true } },
                jobs: { select: { id: true, status: true } },
              },
            },
          },
        });
        // Nothing to publish, or someone already decided.
        if (!change || change.publishedAt !== null || change.publishError !== null) return null;
        const { run } = change;
        const plan = await tx.fixPlan.findFirst({
          where: { implementRunId: runId, status: "approved" },
          select: { runId: true },
        });
        const approval = plan
          ? await tx.approval.findUnique({
              where: { runId_stage: { runId: plan.runId, stage: "plan" } },
              select: { decision: true },
            })
          : null;
        const job = run.jobs.find((candidate) => candidate.id === change.jobId);
        const ready =
          run.type === "implement_fix" &&
          run.status === "succeeded" &&
          job?.status === "succeeded" &&
          approval?.decision === "approved" &&
          run.finding?.status === "fixing" &&
          run.findingId !== null &&
          run.commitSha === change.baseSha &&
          run.repository.disabledAt === null &&
          change.content !== null;
        if (!ready || change.content === null || run.findingId === null) {
          await this.refuse(tx, runId, run.findingId, "not_approved");
          return null;
        }
        const claimed = await tx.fixChange.updateMany({
          where: { id: change.id, publishedAt: null, publishError: null },
          data: { publishedAt: new Date() },
        });
        if (claimed.count !== 1) return null;
        const { repository } = run;
        return {
          runId,
          findingId: run.findingId,
          content: change.content,
          baseSha: change.baseSha,
          branch: change.branch,
          repositoryId: repository.id,
          githubRepoId: Number(repository.githubRepoId),
          installationId: Number(repository.installationId),
          owner: repository.owner,
          name: repository.name,
        } satisfies Prepared;
      }),
    );
    this.changes.notify(runId);
    return outcome;
  }

  private async send(prepared: Prepared): Promise<void> {
    let input: PublishInput;
    try {
      const files = ChangeFilesSchema.parse(JSON.parse(prepared.content));
      // Ids and fixed words only. The finding's title, the plan and the files are untrusted.
      input = {
        installationId: prepared.installationId,
        repositoryId: prepared.githubRepoId,
        owner: prepared.owner,
        name: prepared.name,
        baseSha: prepared.baseSha,
        branch: prepared.branch,
        files,
        commitMessage: `Agent Console: fix for finding ${prepared.findingId}`,
        title: `Agent Console: fix for finding ${prepared.findingId}`,
        body: [
          "A draft pull request opened by Agent Console, after a person approved a plan.",
          "",
          `Finding: ${prepared.findingId}`,
          `Run: ${prepared.runId}`,
          "",
          "Read the diff before you merge. Nothing here has been merged or deployed.",
        ].join("\n"),
      };
    } catch {
      await this.fail(prepared.runId, "github_refused");
      return;
    }
    try {
      const result = await this.github.publishChange(input, async ({ branch, commitSha }) => {
        await this.prisma.fixChange.update({
          where: { runId: prepared.runId },
          data: { commitSha },
          select: { id: true },
        });
        await this.audit.record({
          actor: { type: "system", id: "fixes" },
          action: "fix.pushed",
          target: { type: "run", id: prepared.runId },
          metadata: { branch, commitSha },
        });
      });
      await retryOnWriteConflict(() =>
        this.prisma.$transaction(async (tx) => {
          await tx.$queryRaw`SELECT id FROM \`Repository\` WHERE id = ${prepared.repositoryId} FOR UPDATE`;
          // Not if the sweeper gave up on this publish in the meantime: then only the number is kept.
          const open = await tx.fixChange.updateMany({
            where: { runId: prepared.runId, publishError: null },
            data: {
              commitSha: result.commitSha,
              pullRequestNumber: result.pullRequestNumber,
              // The files are in the pull request now.
              content: null,
            },
          });
          if (open.count === 1) {
            await tx.run.update({
              where: { id: prepared.runId },
              data: { stage: "pull_request" },
              select: { id: true },
            });
          } else {
            await tx.fixChange.updateMany({
              where: { runId: prepared.runId },
              data: { pullRequestNumber: result.pullRequestNumber, commitSha: result.commitSha },
            });
          }
          // The webhook may have arrived first; the other way round it links the row itself.
          await tx.pullRequest.updateMany({
            where: { repositoryId: prepared.repositoryId, number: result.pullRequestNumber },
            data: { runId: prepared.runId },
          });
          // ...and it may already have been closed, before we knew its number.
          const linked = await tx.pullRequest.findUnique({
            where: {
              repositoryId_number: {
                repositoryId: prepared.repositoryId,
                number: result.pullRequestNumber,
              },
            },
            select: { state: true, headSha: true },
          });
          if (open.count === 1 && linked && linked.state !== "open") {
            await settleFinding(tx, this.audit, {
              runId: prepared.runId,
              findingId: prepared.findingId,
              number: result.pullRequestNumber,
              state: linked.state,
              headSha: linked.headSha,
              pushedSha: result.commitSha,
            });
          }
          await this.audit.record(
            {
              actor: { type: "system", id: "fixes" },
              action: "fix.pull_request_opened",
              target: { type: "run", id: prepared.runId },
              metadata: {
                findingId: prepared.findingId,
                number: result.pullRequestNumber,
                branch: result.branch,
                draft: true,
              },
            },
            tx,
          );
        }),
      );
      this.changes.notify(prepared.runId);
    } catch (err) {
      if (err instanceof GitHubError) {
        await this.fail(prepared.runId, errorOf(err), err);
      } else {
        this.logger.error(`Recording run ${prepared.runId} failed (${nameOf(err)})`);
        await this.fail(prepared.runId, "github_refused");
      }
    }
  }

  /** Ends a run whose change couldn't be published, and gives its finding back. */
  private async fail(runId: string, error: FixPublishError, cause?: GitHubError): Promise<void> {
    const found = await this.prisma.run.findUnique({
      where: { id: runId },
      select: { repositoryId: true, findingId: true },
    });
    if (!found) return;
    await retryOnWriteConflict(() =>
      this.prisma.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT id FROM \`Repository\` WHERE id = ${found.repositoryId} FOR UPDATE`;
        const decided = await tx.fixChange.findUnique({
          where: { runId },
          select: { publishError: true, pullRequestNumber: true },
        });
        // Already ended, or opened after all: nothing to undo.
        if (!decided || decided.publishError !== null || decided.pullRequestNumber !== null) return;
        await this.refuse(tx, runId, found.findingId, error, cause);
      }),
    );
    this.changes.notify(runId);
  }

  private async refuse(
    tx: Parameters<Parameters<PrismaService["$transaction"]>[0]>[0],
    runId: string,
    findingId: string | null,
    error: FixPublishError,
    cause?: GitHubError,
  ): Promise<void> {
    await tx.fixChange.updateMany({
      where: { runId },
      data: {
        publishError: error,
        content: null,
        publishedAt: new Date(),
        // A pull request that exists but isn't a draft: a person must see which one.
        ...(cause?.pullRequestNumber ? { pullRequestNumber: cause.pullRequestNumber } : {}),
      },
    });
    const job = await tx.job.findFirst({
      where: { runId },
      orderBy: { id: "desc" },
      select: { id: true },
    });
    if (job) {
      await tx.job.update({
        where: { id: job.id },
        data: { status: "failed", failureReason: "publish_failed" },
        select: { id: true },
      });
    }
    await tx.run.update({ where: { id: runId }, data: { status: "failed" }, select: { id: true } });
    await this.audit.record(
      {
        actor: { type: "system", id: "fixes" },
        action: "fix.publish_failed",
        target: { type: "run", id: runId },
        metadata: {
          error,
          ...(cause?.status ? { status: cause.status } : {}),
          ...(cause?.pullRequestNumber ? { pullRequestNumber: cause.pullRequestNumber } : {}),
        },
      },
      tx,
    );
    // A pull request exists that isn't a draft: the finding stays `fixing` until it is closed, and
    // the webhook follows it by its number.
    if (findingId && !cause?.pullRequestNumber) {
      await reopenFinding(tx, this.audit, findingId, runId, "publish_failed");
    }
  }
}

const nameOf = (err: unknown) => (err instanceof Error ? err.name : "unknown");

function errorOf(err: GitHubError): FixPublishError {
  switch (err.failure) {
    case "branch_exists":
      return "branch_exists";
    case "draft_unsupported":
      return "draft_unsupported";
    case "not_approved":
      return "not_approved";
    default:
      return "github_refused";
  }
}
