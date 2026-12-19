import { LOG_RETENTION_DAYS } from "@agent-console/shared";
import type { JobLimits } from "@agent-console/shared";

/** What one security review may use. The gateway and the worker enforce these (PR 3c to 3e). */
export const SECURITY_REVIEW_LIMITS: JobLimits = {
  maxTurns: 60,
  maxCostUsd: 5,
  timeLimitSeconds: 30 * 60,
};

/** What one explanation may use (docs/plans/phase-4.md). */
export const EXPLAIN_LIMITS: JobLimits = {
  maxTurns: 20,
  maxCostUsd: 1,
  timeLimitSeconds: 10 * 60,
};

/** What writing a plan may use (docs/plans/phase-5.md). */
export const PLAN_FIX_LIMITS: JobLimits = {
  maxTurns: 30,
  maxCostUsd: 2,
  timeLimitSeconds: 15 * 60,
};

/** What carrying out an approved plan may use: the broker's maximums. */
export const IMPLEMENT_FIX_LIMITS: JobLimits = {
  maxTurns: 60,
  maxCostUsd: 5,
  timeLimitSeconds: 30 * 60,
};

/** A plan nobody approved or rejected expires after this long. */
export const FIX_PLAN_TTL_MS = 7 * 24 * 3600_000;

/** A worker that reports nothing for this long has lost its job. */
export const LEASE_MS = 2 * 60_000;
/** Added to the time limit, so a worker that stops an agent on time can still report it. */
export const FINISH_GRACE_MS = 2 * 60_000;

/** A queued job is added to BullMQ again after this long without a start. */
export const REQUEUE_AFTER_MS = 60_000;
/** A job that no worker started in this time fails, so it doesn't block its repository. */
export const START_DEADLINE_MS = 2 * 3600_000;

/** A job's events and raw answer are deleted this long after it ended. Findings and audit stay. */
export const JOB_LOG_RETENTION_MS = LOG_RETENTION_DAYS * 24 * 3600_000;

export const MAX_ACTIVE_REVIEWS_PER_USER = 3;
export const MAX_REVIEWS_PER_USER_PER_HOUR = 10;

/**
 * Daily budgets in USD, per UTC day (docs/plans/phase-3.md, "Daily budgets"). A queued or running
 * job counts its whole cap; an ended one its final cost, or its whole cap when the cost isn't
 * final. A review is refused when its own cap would take a sum over either budget.
 */
export interface DailyBudgets {
  perRepositoryUsd: number;
  totalUsd: number;
}
export const DEFAULT_DAILY_BUDGETS: DailyBudgets = { perRepositoryUsd: 30, totalUsd: 50 };

/** Midnight UTC of the day `now` is in. */
export function startOfUtcDay(now: Date): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
}

/** When a lease given or renewed now ends. It never outlives the job's time limit. */
export function leaseEnd(now: Date, startedAt: Date, timeLimitSeconds: number): Date {
  const hardEnd = startedAt.getTime() + timeLimitSeconds * 1000 + FINISH_GRACE_MS;
  return new Date(Math.min(now.getTime() + LEASE_MS, hardEnd));
}
