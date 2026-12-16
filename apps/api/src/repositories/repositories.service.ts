import {
  BadGatewayException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from "@nestjs/common";
import {
  type ConnectRepositoryRequest,
  GITHUB_APP_NOT_INSTALLED,
  type GitHubAppNotInstalledError,
  type PullRequestListQuery,
  type PullRequestPage,
  PullRequestPageSchema,
  type RepositoryListQuery,
  type RepositoryPage,
  RepositoryPageSchema,
  type RepositorySummary,
} from "@agent-console/shared";
import { AuditService } from "../audit/audit.service";
import type { ClientInfo } from "../common/http";
import { retryOnWriteConflict } from "../common/write-conflict";
import { GitHubAppClient, GitHubError, type GitHubRepository } from "../github/github-app.client";
import { installationProblems } from "../github/installation-rules";
import { Prisma } from "../generated/prisma/client";
import { PrismaService } from "../prisma/prisma.service";
import { assertActorIsActiveAdmin } from "../users/admin-lock";
import { type CiResult, ciStatus } from "./ci-status";

/** Exactly the RepositorySummary fields. GitHub's ids stay inside the API. */
const SUMMARY_SELECT = {
  id: true,
  owner: true,
  name: true,
  defaultBranch: true,
  disabledAt: true,
  createdAt: true,
} as const;

interface SummaryRow {
  id: string;
  owner: string;
  name: string;
  defaultBranch: string;
  disabledAt: Date | null;
  createdAt: Date;
}

function toSummary(row: SummaryRow): RepositorySummary {
  return {
    id: row.id,
    owner: row.owner,
    name: row.name,
    defaultBranch: row.defaultBranch,
    disabledAt: row.disabledAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
  };
}

@Injectable()
export class RepositoriesService {
  private readonly logger = new Logger("Repositories");

  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly github: GitHubAppClient,
  ) {}

  /**
   * Connects a repository the GitHub App is installed on. Everything stored comes from GitHub,
   * asked with the App's own credentials, never from the caller. GitHub's numeric id identifies
   * the repository, so connecting again after a rename, a new installation or a disable updates
   * the same row. Nothing to change: 200 without an audit row.
   */
  async connect(
    input: ConnectRepositoryRequest,
    actorId: string,
    client: ClientInfo,
  ): Promise<RepositorySummary> {
    if (!this.github.configured) {
      throw new ServiceUnavailableException("The GitHub App is not configured");
    }
    const startedAt = new Date();
    // Outside the transaction: up to three calls of 5 s each.
    const { installationId, repository } = await this.lookUp(input);
    return retryOnWriteConflict(() =>
      this.prisma.$transaction(async (tx) => {
        // The actor may have been demoted or disabled during the GitHub calls.
        await assertActorIsActiveAdmin(tx, actorId);
        const locked = await tx.$queryRaw<{ id: string }[]>`
          SELECT id FROM \`Repository\` WHERE githubRepoId = ${repository.id} FOR UPDATE`;
        const data = {
          installationId,
          owner: repository.owner,
          name: repository.name,
          defaultBranch: repository.defaultBranch,
          disabledAt: null,
        };
        const existing = locked[0];
        let previously: "new" | "connected" | "disabled" = "new";
        let saved: SummaryRow;
        if (existing) {
          const stored = await tx.repository.findUniqueOrThrow({
            where: { id: existing.id },
            select: { ...SUMMARY_SELECT, installationId: true, updatedAt: true },
          });
          if (
            stored.disabledAt === null &&
            stored.installationId === BigInt(installationId) &&
            stored.owner === data.owner &&
            stored.name === data.name &&
            stored.defaultBranch === data.defaultBranch
          ) {
            return toSummary(stored);
          }
          // Another admin disabled or reconnected it while we asked GitHub: theirs is the newer
          // decision, and our answer from GitHub may be the older one.
          if (stored.updatedAt >= startedAt) {
            throw new ConflictException("The repository was changed meanwhile, try again");
          }
          previously = stored.disabledAt === null ? "connected" : "disabled";
          saved = await tx.repository.update({
            where: { id: existing.id },
            data,
            select: SUMMARY_SELECT,
          });
        } else {
          saved = await tx.repository.create({
            data: { ...data, githubRepoId: repository.id },
            select: SUMMARY_SELECT,
          });
        }
        await this.audit.record(
          {
            actor: { type: "user", id: actorId },
            action: "repository.connected",
            target: { type: "repository", id: saved.id },
            metadata: {
              owner: data.owner,
              name: data.name,
              githubRepoId: repository.id,
              installationId,
              previously,
            },
            ...client,
          },
          tx,
        );
        return toSummary(saved);
      }),
    );
  }

  /**
   * Stops processing a repository's webhooks. It keeps its data, and connecting it again turns it
   * back on. Takes the same row lock as webhooks, so an event either commits before the disable
   * or is ignored. Already disabled: 200 without an audit row.
   */
  async disable(
    id: string,
    actorId: string,
    client: ClientInfo,
    now = new Date(),
  ): Promise<RepositorySummary> {
    return retryOnWriteConflict(() =>
      this.prisma.$transaction(async (tx) => {
        await assertActorIsActiveAdmin(tx, actorId);
        const locked = await tx.$queryRaw<{ id: string }[]>`
          SELECT id FROM \`Repository\` WHERE id = ${id} FOR UPDATE`;
        if (locked.length === 0) throw new NotFoundException("Repository not found");
        const stored = await tx.repository.findUniqueOrThrow({
          where: { id },
          select: SUMMARY_SELECT,
        });
        if (stored.disabledAt !== null) return toSummary(stored);
        const updated = await tx.repository.update({
          where: { id },
          data: { disabledAt: now },
          select: SUMMARY_SELECT,
        });
        await this.audit.record(
          {
            actor: { type: "user", id: actorId },
            action: "repository.disabled",
            target: { type: "repository", id },
            metadata: { owner: updated.owner, name: updated.name },
            ...client,
          },
          tx,
        );
        return toSummary(updated);
      }),
    );
  }

  /** Oldest first (uuid v7 order) with an exclusive id cursor. */
  async list(query: RepositoryListQuery): Promise<RepositoryPage> {
    const rows = await this.prisma.repository.findMany({
      where: {
        ...(query.cursor ? { id: { gt: query.cursor } } : {}),
        ...(query.status === "active" ? { disabledAt: null } : {}),
        ...(query.status === "disabled" ? { disabledAt: { not: null } } : {}),
      },
      orderBy: { id: "asc" },
      take: query.limit + 1,
      select: SUMMARY_SELECT,
    });
    const page = rows.slice(0, query.limit);
    return RepositoryPageSchema.parse({
      items: page.map(toSummary),
      nextCursor: rows.length > query.limit ? (page.at(-1)?.id ?? null) : null,
    });
  }

  /** Highest number first. The CI status is worked out from the head commit's checks. */
  async pullRequests(id: string, query: PullRequestListQuery): Promise<PullRequestPage> {
    const repository = await this.prisma.repository.findUnique({
      where: { id },
      select: { githubRepoId: true },
    });
    if (!repository) throw new NotFoundException("Repository not found");
    const rows = await this.prisma.pullRequest.findMany({
      where: {
        repositoryId: id,
        ...(query.cursor ? { number: { lt: query.cursor } } : {}),
        ...(query.state ? { state: query.state } : {}),
      },
      orderBy: { number: "desc" },
      take: query.limit + 1,
      select: {
        number: true,
        title: true,
        state: true,
        draft: true,
        headRef: true,
        headSha: true,
        headRepoGithubId: true,
        baseRef: true,
        githubUpdatedAt: true,
      },
    });
    const page = rows.slice(0, query.limit);
    const checks = await this.checksByCommit(
      id,
      page.map((row) => row.headSha),
    );
    return PullRequestPageSchema.parse({
      items: page.map(({ headRepoGithubId, githubUpdatedAt, ...row }) => ({
        ...row,
        fromFork: headRepoGithubId !== repository.githubRepoId,
        ciStatus: ciStatus(checks.get(row.headSha) ?? []),
        updatedAt: githubUpdatedAt.toISOString(),
      })),
      nextCursor: rows.length > query.limit ? (page.at(-1)?.number ?? null) : null,
    });
  }

  /**
   * Each commit's newest run of every workflow (or app) and trigger. GitHub's run ids only grow.
   * Picked in SQL, because scheduled or manual runs can pile up on one commit without limit.
   */
  private async checksByCommit(
    repositoryId: string,
    shas: string[],
  ): Promise<Map<string, CiResult[]>> {
    const byCommit = new Map<string, CiResult[]>();
    if (shas.length === 0) return byCommit;
    const rows = await this.prisma.$queryRaw<(CiResult & { headSha: string })[]>`
      SELECT headSha, status, conclusion FROM (
        SELECT headSha, status, conclusion, ROW_NUMBER() OVER (
          PARTITION BY headSha, source, producerId, event ORDER BY externalId DESC
        ) AS newest
        FROM \`CiCheck\`
        WHERE repositoryId = ${repositoryId} AND headSha IN (${Prisma.join(shas)})
      ) AS runs
      WHERE newest = 1`;
    for (const { headSha, ...result } of rows) {
      const list = byCommit.get(headSha);
      if (list) list.push(result);
      else byCommit.set(headSha, [result]);
    }
    return byCommit;
  }

  private async lookUp({
    owner,
    name,
  }: ConnectRepositoryRequest): Promise<{ installationId: number; repository: GitHubRepository }> {
    try {
      const installation = await this.github.findInstallation(owner, name);
      if (!installation) throw this.notInstalled();
      if (installation.suspended) {
        throw new ConflictException("The GitHub App's installation is suspended");
      }
      const problems = installationProblems(installation);
      if (problems.length > 0) {
        throw new ConflictException(
          `The GitHub App's installation doesn't have exactly the approved access: ${problems.join("; ")}`,
        );
      }
      const repository = await this.github.readRepository(installation.id, owner, name);
      return { installationId: installation.id, repository };
    } catch (err) {
      if (!(err instanceof GitHubError)) throw err;
      if (err.failure === "redirected") {
        throw new NotFoundException(
          "The repository was renamed or moved. Use its current owner and name",
        );
      }
      // Uninstalled between the two calls.
      if (err.failure === "not_found") throw this.notInstalled();
      // "refused (401)" usually means a wrong App id or key, or a clock that is off.
      this.logger.error(`Connecting a repository failed. ${err.message}`);
      throw new BadGatewayException("GitHub didn't answer as expected, try again later");
    }
  }

  /** GitHub answers the same for "not installed", "no such repository" and an old name, so do we. */
  private notInstalled(): NotFoundException {
    const body: GitHubAppNotInstalledError = {
      statusCode: 404,
      error: "Not Found",
      message:
        "The GitHub App isn't installed on this repository, or the repository was renamed, moved or doesn't exist",
      code: GITHUB_APP_NOT_INSTALLED,
      installUrl: this.github.installUrl,
    };
    return new NotFoundException(body);
  }
}
