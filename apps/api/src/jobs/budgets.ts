import type { Prisma } from "../generated/prisma/client";
import { startOfUtcDay } from "./job-policy";

/** The daily budgets (DailyBudgets). Production uses DEFAULT_DAILY_BUDGETS; tests set their own. */
export const DAILY_BUDGETS = Symbol("DAILY_BUDGETS");

/**
 * What today's jobs count towards the budgets, for one repository and in total. Queued and running
 * jobs count their whole cap; ended ones their final cost, or their whole cap when the cost isn't
 * final. A job that never started spent nothing. Callers hold the budget lock.
 */
export async function spentToday(
  db: Prisma.TransactionClient,
  repositoryId: string,
  now: Date,
): Promise<{ repository: number; total: number }> {
  const day = startOfUtcDay(now);
  const [row] = await db.$queryRaw<{ repository: unknown; total: unknown }[]>`
    SELECT
      COALESCE(SUM(CASE WHEN r.repositoryId = ${repositoryId} THEN c.counted ELSE 0 END), 0)
        AS repository,
      COALESCE(SUM(c.counted), 0) AS total
    FROM (
      SELECT j.runId,
        CASE
          WHEN j.status IN ('queued', 'running') THEN j.maxCostUsd
          WHEN j.startedAt IS NULL THEN 0
          WHEN j.costFinal THEN j.costUsd
          ELSE j.maxCostUsd
        END AS counted
      FROM \`Job\` j
      WHERE j.status IN ('queued', 'running') OR j.finishedAt >= ${day}
    ) c
    JOIN \`Run\` r ON r.id = c.runId`;
  return {
    repository: Number(String(row?.repository ?? 0)),
    total: Number(String(row?.total ?? 0)),
  };
}
