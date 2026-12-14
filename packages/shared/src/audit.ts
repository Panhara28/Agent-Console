import { z } from "zod";

export const ActorTypeSchema = z.enum(["user", "agent", "system", "anonymous"]);
export type ActorType = z.infer<typeof ActorTypeSchema>;

/** Every audited action. Add new actions here so they're reviewed with the change that adds them. */
export const AuditActionSchema = z.enum([
  "auth.login",
  "auth.login_failed",
  "auth.logout",
  "auth.refresh",
  "auth.refresh_reuse_detected",
  "user.created",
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
