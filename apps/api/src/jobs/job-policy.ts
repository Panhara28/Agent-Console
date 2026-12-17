import type { JobLimits } from "@agent-console/shared";

/** What one security review may use. The gateway and the worker enforce these (PR 3c to 3e). */
export const SECURITY_REVIEW_LIMITS: JobLimits = {
  maxTurns: 60,
  maxCostUsd: 5,
  timeLimitSeconds: 30 * 60,
};

/** A worker that reports nothing for this long has lost its job. */
export const LEASE_MS = 2 * 60_000;
/** Added to the time limit, so a worker that stops an agent on time can still report it. */
export const FINISH_GRACE_MS = 2 * 60_000;

/** A queued job is added to BullMQ again after this long without a start. */
export const REQUEUE_AFTER_MS = 60_000;
/** A job that no worker started in this time fails, so it doesn't block its repository. */
export const START_DEADLINE_MS = 2 * 3600_000;

/** A job's events and raw answer are deleted this long after it ended. Findings and audit stay. */
export const JOB_LOG_RETENTION_MS = 30 * 24 * 3600_000;

export const MAX_ACTIVE_REVIEWS_PER_USER = 3;
export const MAX_REVIEWS_PER_USER_PER_HOUR = 10;

/** When a lease given or renewed now ends. It never outlives the job's time limit. */
export function leaseEnd(now: Date, startedAt: Date, timeLimitSeconds: number): Date {
  const hardEnd = startedAt.getTime() + timeLimitSeconds * 1000 + FINISH_GRACE_MS;
  return new Date(Math.min(now.getTime() + LEASE_MS, hardEnd));
}
