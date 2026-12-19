import { z } from "zod";
import { IdSchema } from "./ids";
import { AgentFindingSchema, ExplanationResultSchema } from "./findings";
import { ChangeSetSchema, FixPlanResultSchema } from "./fixes";
import { RunStageSchema, RunTypeSchema, WorkerFailureReasonSchema } from "./runs";
import { untrustedText } from "./text";

// The contract between the API and the worker: the BullMQ payload and the /internal/jobs routes.

export const JOB_QUEUE_NAME = "agent-jobs";

/** Everything Redis holds about a job. Never add a token, a prompt or repository details. */
export const JobQueuePayloadSchema = z.object({ jobId: IdSchema }).strict();
export type JobQueuePayload = z.infer<typeof JobQueuePayloadSchema>;

export const JobIdParamSchema = IdSchema;

export const JobLimitsSchema = z
  .object({
    maxTurns: z.number().int().positive(),
    maxCostUsd: z.number().positive(),
    timeLimitSeconds: z.number().int().positive(),
  })
  .strict();
export type JobLimits = z.infer<typeof JobLimitsSchema>;

/**
 * POST /internal/jobs/:id/start. The lease proves that this worker runs the job. It ends soon
 * after the worker's last event request, so a worker must send one (an empty one will do) often.
 */
export const StartJobResponseSchema = z
  .object({
    jobId: z.string(),
    runId: z.string(),
    type: RunTypeSchema,
    leaseId: IdSchema,
    leaseExpiresAt: z.string(),
    limits: JobLimitsSchema,
    /** What to explain; only for explain_finding jobs. Its text is untrusted. */
    finding: AgentFindingSchema.optional(),
    /** The approved plan to carry out; only for implement_fix jobs. Untrusted. */
    plan: FixPlanResultSchema.optional(),
  })
  .strict();
export type StartJobResponse = z.infer<typeof StartJobResponseSchema>;

export const JobLeaseRequestSchema = z.object({ leaseId: IdSchema }).strict();
export type JobLeaseRequest = z.infer<typeof JobLeaseRequestSchema>;

/** POST /internal/jobs/:id/source-token. Once per job. Never log or store the token. */
export const SourceTokenResponseSchema = z
  .object({
    /** Reads the contents of this one repository, for at most an hour. Revoke it after use. */
    token: z.string(),
    expiresAt: z.string(),
    owner: z.string(),
    name: z.string(),
    commitSha: z.string().regex(/^[0-9a-f]{40}$/),
  })
  .strict();
export type SourceTokenResponse = z.infer<typeof SourceTokenResponseSchema>;

export const JobUsageSchema = z
  .object({
    turns: z.number().int().min(0).max(1_000_000),
    inputTokens: z.number().int().min(0).max(2_147_483_647),
    outputTokens: z.number().int().min(0).max(2_147_483_647),
    costUsd: z.number().min(0).max(99_999),
    /**
     * True only when the cost is the gateway's final count for the whole job. Anything else counts
     * as the job's whole cap in the daily budgets, so a crash can't make room.
     */
    costFinal: z.boolean().optional(),
  })
  .strict();
export type JobUsage = z.infer<typeof JobUsageSchema>;

export const MAX_LOG_TEXT_LENGTH = 8_000;
/** Bytes of the text once it is JSON, so the last report always fits the API's 100 KB limit. */
export const MAX_RAW_RESULT_BYTES = 80_000;
/**
 * Bounds what one job can store (40 MB of ASCII). Past it the worker drops further logs, but it
 * can always still report the end.
 */
export const MAX_JOB_EVENTS = 5_000;

const seq = z.number().int().min(1).max(MAX_JOB_EVENTS);

/** The size of a text inside a JSON body: quotes, newlines and non-ASCII characters count for more. */
export function jsonBytes(text: string): number {
  return new TextEncoder().encode(JSON.stringify(text)).length;
}

export const StageChangedEventSchema = z
  .object({
    seq,
    type: z.literal("stage_changed"),
    payload: z.object({ stage: RunStageSchema }).strict(),
  })
  .strict();
export const LogEventSchema = z
  .object({
    seq,
    type: z.literal("log"),
    payload: z
      .object({
        source: z.enum(["worker", "agent", "tool"]),
        text: untrustedText(MAX_LOG_TEXT_LENGTH),
      })
      .strict(),
  })
  .strict();
export const FindingEventSchema = z
  .object({ seq, type: z.literal("finding"), payload: AgentFindingSchema })
  .strict();
export const JobFinishedEventSchema = z
  .object({
    seq: z
      .number()
      .int()
      .min(1)
      .max(MAX_JOB_EVENTS + 1),
    type: z.literal("job_finished"),
    payload: z.discriminatedUnion("outcome", [
      z
        .object({
          outcome: z.literal("succeeded"),
          usage: JobUsageSchema,
          /** Required from explain_finding jobs. */
          explanation: ExplanationResultSchema.optional(),
          /** Required from plan_fix jobs. */
          plan: FixPlanResultSchema.optional(),
        })
        .strict(),
      z
        .object({
          outcome: z.literal("failed"),
          reason: WorkerFailureReasonSchema,
          usage: JobUsageSchema,
          /** The agent's answer when it wasn't valid. Stored for admins, never sent to browsers. */
          rawResult: untrustedText(MAX_RAW_RESULT_BYTES)
            .refine((text) => jsonBytes(text) <= MAX_RAW_RESULT_BYTES, "is too large")
            .optional(),
        })
        .strict(),
    ]),
  })
  .strict();

export const JobEventSchema = z.discriminatedUnion("type", [
  StageChangedEventSchema,
  LogEventSchema,
  FindingEventSchema,
  JobFinishedEventSchema,
]);
export type JobEvent = z.infer<typeof JobEventSchema>;

/**
 * POST /internal/jobs/:id/events. Sequence numbers start at 1 and have no gaps. Sending events
 * again is safe: those already stored are skipped. An empty list only renews the lease.
 */
export const JobEventsRequestSchema = z
  .object({ leaseId: IdSchema, events: z.array(JobEventSchema).max(100) })
  .strict()
  .refine(
    ({ events }) => events.every((event, i) => event.seq === (events[0]?.seq ?? 0) + i),
    "sequence numbers must be consecutive",
  )
  .refine(
    ({ events }) => events.slice(0, -1).every((event) => event.type !== "job_finished"),
    "job_finished must be the last event",
  );
export type JobEventsRequest = z.infer<typeof JobEventsRequestSchema>;

export const JobEventsResponseSchema = z
  .object({
    lastSeq: z.number().int(),
    /** Null once the job has finished. */
    leaseExpiresAt: z.string().nullable(),
  })
  .strict();
export type JobEventsResponse = z.infer<typeof JobEventsResponseSchema>;

/** `code` of the 409s on the /internal/jobs routes. The worker stops the job on every one. */
export const JobConflictCodeSchema = z.enum([
  "job_not_startable",
  "job_lease_lost",
  "job_events_gap",
  "source_token_already_issued",
  "source_unavailable",
  /** A change set for a run whose plan isn't approved for it. */
  "not_approved",
  "change_set_already_received",
]);
export type JobConflictCode = z.infer<typeof JobConflictCodeSchema>;

/** POST /internal/jobs/:id/change-set: what an implement_fix job built. The API checks it again. */
export const ChangeSetRequestSchema = z
  .object({ leaseId: IdSchema, changeSet: ChangeSetSchema })
  .strict();
export type ChangeSetRequest = z.infer<typeof ChangeSetRequestSchema>;

export const ChangeSetResponseSchema = z.object({ files: z.number().int() }).strict();
export type ChangeSetResponse = z.infer<typeof ChangeSetResponseSchema>;
