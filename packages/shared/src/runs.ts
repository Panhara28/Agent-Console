import { z } from "zod";
import { IdSchema } from "./ids";

export const RunIdParamSchema = IdSchema;

export const RUN_TYPES = [
  "security_review",
  "explain_finding",
  "plan_fix",
  "implement_fix",
] as const;
export const RunTypeSchema = z.enum(RUN_TYPES);
export type RunType = z.infer<typeof RunTypeSchema>;

export const RUN_STATUSES = ["queued", "running", "succeeded", "failed"] as const;
export const RunStatusSchema = z.enum(RUN_STATUSES);
export type RunStatus = z.infer<typeof RunStatusSchema>;

/** The pipeline, in order. A security review only ever has the stage `security_review`. */
export const RUN_STAGES = [
  "plan",
  "code",
  "test",
  "security_review",
  "pull_request",
  "ci",
  "merge",
  "staging",
  "production",
] as const;
export const RunStageSchema = z.enum(RUN_STAGES);
export type RunStage = z.infer<typeof RunStageSchema>;

/** Why a job failed, as the worker reports it. */
export const WORKER_FAILURE_REASONS = [
  "source_error",
  "sandbox_error",
  "agent_error",
  "invalid_output",
  "turn_limit",
  "cost_limit",
  "time_limit",
] as const;
export const WorkerFailureReasonSchema = z.enum(WORKER_FAILURE_REASONS);
export type WorkerFailureReason = z.infer<typeof WorkerFailureReasonSchema>;

/** All reasons, including those only the API sets. */
export const FailureReasonSchema = z.enum([
  ...WORKER_FAILURE_REASONS,
  /** The worker stopped reporting, or ran past the time limit. */
  "lease_expired",
  /** No worker picked the job up in time. */
  "not_started",
  "repository_disabled",
  /** The user who requested it was disabled before it started. */
  "user_disabled",
  /** The user who requested it lost the role that allows it before it started. */
  "user_role_lost",
  /** An approved change set couldn't be turned into a draft pull request. */
  "publish_failed",
]);
export type FailureReason = z.infer<typeof FailureReasonSchema>;

export const RunSchema = z
  .object({
    id: z.string(),
    repositoryId: z.string(),
    /** From our own database, for display and links. */
    repository: z.object({ owner: z.string(), name: z.string() }).strict(),
    startedById: z.string(),
    type: RunTypeSchema,
    /** The finding an explain_finding run is about; null for other runs. */
    findingId: z.string().nullable(),
    status: RunStatusSchema,
    stage: RunStageSchema,
    /** The commit under review; null until the worker has asked for the source. */
    commitSha: z.string().nullable(),
    /** Counted by the model gateway, not reported by the agent. */
    costUsd: z.number(),
    failureReason: FailureReasonSchema.nullable(),
    createdAt: z.string(),
    startedAt: z.string().nullable(),
    finishedAt: z.string().nullable(),
  })
  .strict();
export type Run = z.infer<typeof RunSchema>;

/** Newest first (uuid v7 order), paged by an exclusive id cursor. */
export const RunListQuerySchema = z
  .object({
    cursor: IdSchema.optional(),
    limit: z.coerce.number().int().min(1).max(100).default(50),
    repositoryId: IdSchema.optional(),
    status: RunStatusSchema.optional(),
  })
  .strict();
export type RunListQuery = z.infer<typeof RunListQuerySchema>;

export const RunPageSchema = z
  .object({ items: z.array(RunSchema), nextCursor: z.string().nullable() })
  .strict();
export type RunPage = z.infer<typeof RunPageSchema>;

/** `code` of the 409 when the repository already has a review queued or running. */
export const REVIEW_ALREADY_ACTIVE = "review_already_active" as const;
/** `code` of the 429 when the user has too many active reviews, or started too many recently. */
export const REVIEW_LIMIT_REACHED = "review_limit_reached" as const;

/** A run's log is deleted this long after it was written. */
export const LOG_RETENTION_DAYS = 30;
