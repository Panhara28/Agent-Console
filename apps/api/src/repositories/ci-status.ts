import type { CiStatus } from "@agent-console/shared";

export interface CiResult {
  status: string;
  conclusion: string | null;
}

/** Everything else (failure, cancelled, timed_out, or a value GitHub adds later) is a failure. */
const PASSED = new Set(["success", "neutral", "skipped"]);

/**
 * The CI status of one commit, from the newest run of each check on it. A failure shows at once,
 * without waiting for the checks still running.
 */
export function ciStatus(checks: readonly CiResult[]): CiStatus {
  if (checks.length === 0) return "none";
  const results = checks.map((check): CiStatus => {
    if (check.status !== "completed") return "pending";
    return PASSED.has(check.conclusion ?? "") ? "success" : "failure";
  });
  if (results.includes("failure")) return "failure";
  return results.includes("pending") ? "pending" : "success";
}
