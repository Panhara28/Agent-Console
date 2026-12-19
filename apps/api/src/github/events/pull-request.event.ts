import { z } from "zod";
import type { AuditService } from "../../audit/audit.service";
import type { Prisma } from "../../generated/prisma/client";
import { reopenFinding } from "../../jobs/reopen-finding";
import { FIX_BRANCH_PREFIX } from "../write-allowlist";
import type { WebhookEvent } from "../webhook-events";
import { displayText, IdSchema, RefSchema, ShaSchema, TimestampSchema } from "./fields";

const PayloadSchema = z.object({
  pull_request: z.object({
    number: z.int().positive().max(2_147_483_647),
    title: displayText(512),
    state: z.enum(["open", "closed"]),
    merged: z.boolean(),
    draft: z.boolean().default(false),
    updated_at: TimestampSchema,
    // repo is null when the fork was deleted.
    head: z.object({
      ref: RefSchema,
      sha: ShaSchema,
      repo: z.object({ id: IdSchema }).nullable(),
    }),
    base: z.object({ ref: RefSchema }),
  }),
});

/** Keeps the latest known state of each pull request, ordered by GitHub's updated_at. */
export const pullRequestEvent: WebhookEvent = {
  actions: new Set([
    "opened",
    "reopened",
    "closed",
    "synchronize",
    "edited",
    "ready_for_review",
    "converted_to_draft",
  ]),
  prepare(payload) {
    const { pull_request: pr } = PayloadSchema.parse(payload);
    const state = {
      title: pr.title,
      state: pr.merged ? ("merged" as const) : pr.state,
      draft: pr.draft,
      headRef: pr.head.ref,
      headSha: pr.head.sha,
      headRepoGithubId: pr.head.repo?.id ?? null,
      baseRef: pr.base.ref,
      githubUpdatedAt: pr.updated_at,
    };
    return async (tx, repositoryId, audit) => {
      const key = { repositoryId_number: { repositoryId, number: pr.number } };
      const stored = await tx.pullRequest.findUnique({
        where: key,
        select: { githubUpdatedAt: true },
      });
      if (stored && stored.githubUpdatedAt > state.githubUpdatedAt) return false;
      await tx.pullRequest.upsert({
        where: key,
        create: { repositoryId, number: pr.number, ...state },
        update: state,
        select: { id: true },
      });
      await followFix(tx, audit, repositoryId, pr.number, state);
      return true;
    };
  },
};

/**
 * Links the pull request that a fix opened to its run, and follows it: a merge closes the finding,
 * a close without a merge gives it back. Only a pull request from our own branch in this
 * repository, with the number that we recorded when we opened it, counts: anyone who can push a
 * branch could otherwise name one after a run.
 */
async function followFix(
  tx: Prisma.TransactionClient,
  audit: AuditService,
  repositoryId: string,
  number: number,
  state: {
    state: "open" | "closed" | "merged";
    headRef: string;
    headRepoGithubId: number | bigint | null;
  },
): Promise<void> {
  if (!state.headRef.startsWith(FIX_BRANCH_PREFIX)) return;
  const repository = await tx.repository.findUnique({
    where: { id: repositoryId },
    select: { githubRepoId: true },
  });
  if (repository === null || state.headRepoGithubId === null) return;
  if (BigInt(state.headRepoGithubId) !== repository.githubRepoId) return;
  const change = await tx.fixChange.findFirst({
    where: { branch: state.headRef, pullRequestNumber: number, run: { repositoryId } },
    select: { runId: true, branch: true, run: { select: { findingId: true } } },
  });
  // The column ignores case, git doesn't.
  if (!change || change.branch !== state.headRef) return;
  await tx.pullRequest.updateMany({
    where: { repositoryId, number },
    data: { runId: change.runId },
  });
  const { findingId } = change.run;
  if (!findingId || state.state === "open") return;
  if (state.state === "closed") {
    await reopenFinding(tx, audit, findingId, change.runId, "pull_request_closed");
    return;
  }
  // Merged: the finding is fixed, whether or not it had been given back in between.
  const moved = await tx.finding.updateMany({
    where: { id: findingId, status: { in: ["fixing", "open"] } },
    data: { status: "fixed" },
  });
  if (moved.count !== 1) return;
  await audit.record(
    {
      actor: { type: "system", id: "github" },
      action: "finding.status_changed",
      target: { type: "finding", id: findingId },
      metadata: { to: "fixed", runId: change.runId, reason: "pull_request_merged", number },
    },
    tx,
  );
}
