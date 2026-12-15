import type { CiStatus } from "@agent-console/shared";

export interface CiCheckRow {
  source: string;
  externalId: bigint;
  producerId: bigint;
  event: string | null;
  status: string;
  conclusion: string | null;
}

/** Everything else (failure, cancelled, timed_out, or a value GitHub adds later) is a failure. */
const PASSED = new Set(["success", "neutral", "skipped"]);

/**
 * The CI status of one commit. A workflow can run several times on a commit, so only the newest
 * run of each workflow (or app) and trigger counts. GitHub's run ids only grow. A failure shows
 * at once, without waiting for the checks still running.
 */
export function ciStatus(checks: readonly CiCheckRow[]): CiStatus {
  const newest = new Map<string, CiCheckRow>();
  for (const check of checks) {
    const key = `${check.source}:${check.producerId}:${check.event ?? ""}`;
    const other = newest.get(key);
    if (!other || check.externalId > other.externalId) newest.set(key, check);
  }
  if (newest.size === 0) return "none";
  const results = [...newest.values()].map((check): CiStatus => {
    if (check.status !== "completed") return "pending";
    return PASSED.has(check.conclusion ?? "") ? "success" : "failure";
  });
  if (results.includes("failure")) return "failure";
  return results.includes("pending") ? "pending" : "success";
}
