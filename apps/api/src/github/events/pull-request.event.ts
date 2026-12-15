import { z } from "zod";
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
    return async (tx, repositoryId) => {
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
      return true;
    };
  },
};
