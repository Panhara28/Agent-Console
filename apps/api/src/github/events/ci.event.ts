import { z } from "zod";
import type { CiSource, Prisma } from "../../generated/prisma/client";
import type { WebhookEvent } from "../webhook-events";
import { displayText, IdSchema, ShaSchema, StateSchema, TimestampSchema } from "./fields";

/** The app that reports GitHub Actions. Its suites are skipped: workflow_run covers them. */
const GITHUB_ACTIONS_SLUG = "github-actions";

interface CiProgress {
  runAttempt: number;
  status: string;
  githubUpdatedAt: Date;
}

/**
 * True when `stored` is further along than `incoming`, which must then not be applied. A re-run
 * (higher attempt) starts over; within one attempt, completed is final. GitHub's timestamps have
 * one-second precision, so they alone can't order "in_progress" and "completed".
 */
export function isFurtherAlong(stored: CiProgress, incoming: CiProgress): boolean {
  if (stored.runAttempt !== incoming.runAttempt) return stored.runAttempt > incoming.runAttempt;
  const storedDone = stored.status === "completed";
  if (storedDone !== (incoming.status === "completed")) return storedDone;
  return stored.githubUpdatedAt > incoming.githubUpdatedAt;
}

type CiState = CiProgress & {
  producerId: number;
  event: string | null;
  name: string;
  headSha: string;
  conclusion: string | null;
};

async function applyCiState(
  tx: Prisma.TransactionClient,
  repositoryId: string,
  source: CiSource,
  externalId: number,
  state: CiState,
): Promise<boolean> {
  const key = { repositoryId_source_externalId: { repositoryId, source, externalId } };
  const stored = await tx.ciCheck.findUnique({
    where: key,
    select: { runAttempt: true, status: true, githubUpdatedAt: true },
  });
  if (stored && isFurtherAlong(stored, state)) return false;
  await tx.ciCheck.upsert({
    where: key,
    create: { repositoryId, source, externalId, ...state },
    update: state,
    select: { id: true },
  });
  return true;
}

const WorkflowRunPayloadSchema = z.object({
  workflow_run: z.object({
    id: IdSchema,
    workflow_id: IdSchema,
    name: displayText(255).nullish(),
    event: z.string().regex(/^[a-z_]{1,64}$/),
    head_sha: ShaSchema,
    status: StateSchema,
    conclusion: StateSchema.nullable(),
    run_attempt: z.int().positive().max(2_147_483_647).default(1),
    updated_at: TimestampSchema,
  }),
});

/** GitHub Actions. Keyed by commit: these can arrive before the pull request's own event. */
export const workflowRunEvent: WebhookEvent = {
  actions: new Set(["requested", "in_progress", "completed"]),
  prepare(payload) {
    const { workflow_run: run } = WorkflowRunPayloadSchema.parse(payload);
    return (tx, repositoryId) =>
      applyCiState(tx, repositoryId, "workflow_run", run.id, {
        producerId: run.workflow_id,
        event: run.event,
        name: run.name || `Workflow ${run.workflow_id}`,
        headSha: run.head_sha,
        status: run.status,
        conclusion: run.conclusion,
        runAttempt: run.run_attempt,
        githubUpdatedAt: run.updated_at,
      });
  },
};

const CheckSuitePayloadSchema = z.object({
  check_suite: z.object({
    id: IdSchema,
    head_sha: ShaSchema,
    status: StateSchema,
    conclusion: StateSchema.nullable(),
    updated_at: TimestampSchema,
    // Null when the app was deleted.
    app: z.object({ id: IdSchema, slug: z.string().optional(), name: displayText(255) }).nullable(),
  }),
});

/**
 * Other CI apps. With the read-only Checks permission GitHub sends only "completed", so these
 * never show as pending.
 */
export const checkSuiteEvent: WebhookEvent = {
  actions: new Set(["completed"]),
  prepare(payload) {
    const { check_suite: suite } = CheckSuitePayloadSchema.parse(payload);
    const { app } = suite;
    if (!app || app.slug === GITHUB_ACTIONS_SLUG) return null;
    return (tx, repositoryId) =>
      applyCiState(tx, repositoryId, "check_suite", suite.id, {
        producerId: app.id,
        event: null,
        name: app.name,
        headSha: suite.head_sha,
        status: suite.status,
        conclusion: suite.conclusion,
        runAttempt: 1,
        githubUpdatedAt: suite.updated_at,
      });
  },
};
