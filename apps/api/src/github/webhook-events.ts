import { z } from "zod";
import type { AuditService } from "../audit/audit.service";
import type { Prisma } from "../generated/prisma/client";
import { checkSuiteEvent, workflowRunEvent } from "./events/ci.event";
import { deploymentStatusEvent } from "./events/deployment-status.event";
import { pullRequestEvent } from "./events/pull-request.event";

/**
 * Applies one event to a repository, inside the webhook transaction and under the repository's
 * row lock. Returns false when the stored state is already newer, so nothing was changed.
 */
export type ApplyEvent = (
  tx: Prisma.TransactionClient,
  repositoryId: string,
  /** For effects beyond the stored state, such as a finding that a merged fix closes. */
  audit: AuditService,
) => Promise<boolean>;

export interface WebhookEvent {
  /** The actions that can change what we store; every other action is ignored. */
  actions: ReadonlySet<string>;
  /** Validates the payload (throws a ZodError). Null: valid, but nothing for us in it. */
  prepare(payload: unknown): ApplyEvent | null;
}

/** The handled X-GitHub-Event values. Anything else is acknowledged and ignored. */
export const WEBHOOK_EVENTS: ReadonlyMap<string, WebhookEvent> = new Map([
  ["pull_request", pullRequestEvent],
  ["workflow_run", workflowRunEvent],
  ["check_suite", checkSuiteEvent],
  ["deployment_status", deploymentStatusEvent],
]);

/**
 * What every handled payload has. Payload schemas drop unknown fields instead of refusing them
 * (unlike our own request schemas, which are strict), because GitHub adds fields at any time.
 * `installation` is missing on webhooks configured on a repository instead of through the App.
 */
export const EnvelopeSchema = z.object({
  action: z.string().max(64),
  repository: z.object({ id: z.int().positive() }),
  installation: z.object({ id: z.int().positive() }).optional(),
});
