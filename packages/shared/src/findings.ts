import { z } from "zod";
import { IdSchema } from "./ids";
import { untrustedText } from "./text";

/** Most severe first. */
export const FINDING_SEVERITIES = ["critical", "high", "medium", "low", "info"] as const;
export const FindingSeveritySchema = z.enum(FINDING_SEVERITIES);
export type FindingSeverity = z.infer<typeof FindingSeveritySchema>;

export const FINDING_STATUSES = ["open", "fixing", "fixed", "ignored"] as const;
export const FindingStatusSchema = z.enum(FINDING_STATUSES);
export type FindingStatus = z.infer<typeof FindingStatusSchema>;

/**
 * A job that reports more than this has failed (`invalid_output`). All of them are saved in one
 * transaction, which must stay well below its 5 s limit even when every text is at its longest.
 */
export const MAX_FINDINGS_PER_JOB = 200;

/** One finding as the agent reports it. Every text field is untrusted (see untrustedText). */
export const AgentFindingSchema = z
  .object({
    severity: FindingSeveritySchema,
    category: untrustedText(100).min(1),
    file: untrustedText(1024).min(1),
    line: z.number().int().min(1).max(10_000_000).nullable(),
    title: untrustedText(300).min(1),
    exploitScenario: untrustedText(8_000),
    fix: untrustedText(8_000),
  })
  .strict();
export type AgentFinding = z.infer<typeof AgentFindingSchema>;

/** The one JSON block in a security review's answer. Anything else fails the job. */
export const ReviewResultSchema = z
  .object({ findings: z.array(AgentFindingSchema).max(MAX_FINDINGS_PER_JOB) })
  .strict();
export type ReviewResult = z.infer<typeof ReviewResultSchema>;

/** A stored finding. The text fields are still untrusted. */
export const FindingSchema = AgentFindingSchema.extend({
  id: z.string(),
  runId: z.string(),
  repositoryId: z.string(),
  status: FindingStatusSchema,
  createdAt: z.string(),
}).strict();
export type Finding = z.infer<typeof FindingSchema>;

/** Paged by an exclusive id cursor. */
export const FindingListQuerySchema = z
  .object({
    cursor: IdSchema.optional(),
    limit: z.coerce.number().int().min(1).max(100).default(50),
    severity: FindingSeveritySchema.optional(),
    status: FindingStatusSchema.optional(),
  })
  .strict();
export type FindingListQuery = z.infer<typeof FindingListQuerySchema>;

export const FindingPageSchema = z
  .object({ items: z.array(FindingSchema), nextCursor: z.string().nullable() })
  .strict();
export type FindingPage = z.infer<typeof FindingPageSchema>;

export const FindingIdParamSchema = IdSchema;

/** GET /findings: across runs, newest first. */
export const AllFindingsQuerySchema = FindingListQuerySchema.extend({
  repositoryId: IdSchema.optional(),
  runId: IdSchema.optional(),
}).strict();
export type AllFindingsQuery = z.infer<typeof AllFindingsQuerySchema>;

export const IGNORE_REASON_MIN_LENGTH = 10;
/** Small enough that the audit row keeps the whole reason (see MAX_METADATA_BYTES in the API). */
export const IGNORE_REASON_MAX_LENGTH = 1000;
// Control characters take six bytes each as JSON. Tabs and line breaks are fine.
const CONTROL_CHARACTER = /(?![\t\n\r])\p{Cc}/u;

export const IgnoreFindingRequestSchema = z
  .object({
    reason: untrustedText(IGNORE_REASON_MAX_LENGTH)
      .refine((text) => !CONTROL_CHARACTER.test(text), "must not contain control characters")
      .transform((text) => text.trim())
      .pipe(z.string().min(IGNORE_REASON_MIN_LENGTH)),
  })
  .strict();
export type IgnoreFindingRequest = z.infer<typeof IgnoreFindingRequestSchema>;
