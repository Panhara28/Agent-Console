import { z } from "zod";

export const ActorTypeSchema = z.enum(["user", "agent", "system", "anonymous"]);
export type ActorType = z.infer<typeof ActorTypeSchema>;

/** Every audited action. Add new actions here so they're reviewed with the change that adds them. */
export const AuditActionSchema = z.enum([
  "auth.login",
  "auth.login_failed",
  "auth.login_rate_limited",
  "auth.logout",
  "auth.refresh",
  "auth.refresh_reuse_detected",
  "user.created",
  "user.role_changed",
  "user.disabled",
  "user.enabled",
  "user.password_changed",
  "user.password_change_failed",
  "github.webhook_processed",
  "repository.connected",
  "repository.disabled",
  "run.requested",
  "job.started",
  "job.source_token_issued",
  "job.finished",
  "finding.ignored",
  "fix_plan.approved",
  "fix_plan.rejected",
  "fix_plan.expired",
  /** The API stored the change set that an implement_fix job returned. */
  "fix.change_received",
  /** The API created a branch for an approved change set. */
  "fix.pushed",
  "fix.pull_request_opened",
  "fix.publish_failed",
  "finding.status_changed",
]);
export type AuditAction = z.infer<typeof AuditActionSchema>;

export const AuditLogEntrySchema = z
  .object({
    id: z.string(),
    createdAt: z.string(),
    actorType: ActorTypeSchema,
    actorId: z.string().nullable(),
    action: z.string(),
    targetType: z.string().nullable(),
    targetId: z.string().nullable(),
    metadata: z.record(z.string(), z.unknown()).nullable(),
    ip: z.string().nullable(),
  })
  .strict();
export type AuditLogEntry = z.infer<typeof AuditLogEntrySchema>;

/** Admin audit-log listing: newest first, paged by an id cursor (exclusive). */
export const AuditLogQuerySchema = z
  .object({
    cursor: z
      .string()
      .regex(/^[1-9][0-9]{0,17}$/, "must be a positive integer id")
      .optional(),
    limit: z.coerce.number().int().min(1).max(100).default(50),
  })
  .strict();
export type AuditLogQuery = z.infer<typeof AuditLogQuerySchema>;

export const AuditLogPageSchema = z
  .object({
    items: z.array(AuditLogEntrySchema),
    nextCursor: z.string().nullable(),
  })
  .strict();
export type AuditLogPage = z.infer<typeof AuditLogPageSchema>;
