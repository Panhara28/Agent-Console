import {
  type AgentFinding,
  type ExplanationResult,
  ExplanationResultSchema,
  type FixPlanResult,
  FixPlanResultSchema,
  parseOnlyBlock,
  ReviewResultSchema,
} from "@agent-console/shared";

/**
 * The findings in the agent's final answer: exactly one ```json block that matches the schema.
 * Null for anything else. The answer is never repaired or guessed at.
 */
export function parseReviewResult(answer: string): AgentFinding[] | null {
  const result = ReviewResultSchema.safeParse(parseOnlyBlock(answer));
  return result.success ? result.data.findings : null;
}

/** The verdict and text in an explanation's final answer, on the same terms. */
export function parseExplanationResult(answer: string): ExplanationResult | null {
  const result = ExplanationResultSchema.safeParse(parseOnlyBlock(answer));
  return result.success ? result.data : null;
}

/** The summary, text and files of a plan_fix job's final answer, on the same terms. */
export function parsePlanResult(answer: string): FixPlanResult | null {
  const result = FixPlanResultSchema.safeParse(parseOnlyBlock(answer));
  return result.success ? result.data : null;
}
